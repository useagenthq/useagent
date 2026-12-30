// XLSX rendering and workbook import.

import ExcelJS from "exceljs";
import {
  columnLabel,
  evaluateWorkbook,
  formatA1,
  FormulaWorkLimitError,
  parseA1,
  parseArtifactCsv as parseCsv,
  renderCell,
  SHEET_MAX_COLS,
  SHEET_MAX_ROWS,
  WORKBOOK_MAX_SHEETS,
  type ArtifactWorkpieceState as WorkpieceState,
  type EvaluatedCell,
  type SheetCell,
  type SheetCellFormat,
  type SheetNumberFormat,
  type Workbook,
  type Worksheet,
} from "@useagent/artifact-workspace";
import {
  assertBoundedOfficeOutput,
  loadBoundedOfficeZip,
  stripControl,
  textForState,
  type FormatExport,
} from "./shared";

/** Cells the formula engine may read in one export: five ranges of the largest
 * size a formula may name, about a third of a second of work on a laptop.
 * Export runs on the backend's event loop and one backend serves every member,
 * so a workbook asking for more (100 formulas of =SUM(A1:GR1000) ask for 20
 * million, seconds of work) must not hold it. Only percent formulas are
 * computed, so a sheet nears it only by summing a long range from every row (a
 * share-of-total column over 1,000 rows). Past it every formula is still
 * written for Excel to compute on open; the cells left take their number
 * format from their stored value, and the export says how many (FormatExport). */
export const XLSX_EXPORT_MAX_CELL_READS = 1_000_000;

function argbColor(hex: string | undefined): string | null {
  if (!hex) return null;
  const raw = hex.replace(/^#/, "");
  const six = raw.length === 3 ? [...raw].map((c) => c + c).join("") : raw.slice(0, 6);
  return /^[0-9a-fA-F]{6}$/.test(six) ? `FF${six.toUpperCase()}` : null;
}

/** Map a canonical number format to the Excel format code exceljs writes. Only
 * a percent format depends on the cell's value, so only it calls `render`. */
function excelNumberFormat(
  numFmt: SheetNumberFormat | undefined,
  render: () => EvaluatedCell,
): string | null {
  switch (numFmt) {
    case "currency":
      return '"$"#,##0.00';
    case "percent": {
      const rendered = render();
      const numeric = Number(rendered.value);
      if (!rendered.numeric || !Number.isFinite(numeric)) return "0.00%";
      const decimals = /\.(\d{1,2})%$/.exec(rendered.display)?.[1]?.length ?? 0;
      return decimals === 0 ? "0%" : decimals === 1 ? "0.0%" : "0.00%";
    }
    case "0":
      return "0";
    case "0.00":
      return "0.00";
    default:
      return null;
  }
}

/** Excel column width (in characters) approximated from a pixel width. */
function excelColumnWidth(px: number): number {
  return Math.max(2, Math.round(((px - 5) / 7) * 100) / 100);
}

function applyCellStyle(target: ExcelJS.Cell, fmt: SheetCellFormat, render: () => EvaluatedCell): void {
  const fontColor = argbColor(fmt.color);
  if (fmt.bold || fmt.italic || fontColor) {
    target.font = {
      ...(fmt.bold ? { bold: true } : {}),
      ...(fmt.italic ? { italic: true } : {}),
      ...(fontColor ? { color: { argb: fontColor } } : {}),
    };
  }
  if (fmt.align) target.alignment = { horizontal: fmt.align };
  const fill = argbColor(fmt.fill);
  if (fill) {
    target.fill = { type: "pattern", pattern: "solid", fgColor: { argb: fill } };
  }
  const numFmt = excelNumberFormat(fmt.numFmt, render);
  if (numFmt) target.numFmt = numFmt;
}

const EXCEL_SHEET_NAME_MAX = 31;

function trimApostrophes(name: string): string {
  return name.replace(/^'+|'+$/g, "");
}

/** The names the sheets are exported under, in order. Excel rejects * ? : \ / [ ]
 * and a leading or trailing apostrophe, allows 31 characters, compares names
 * case-insensitively and reserves "History", so a clashing name gets " (2)",
 * " (3)" and so on, cut to fit. */
function excelSheetNames(names: readonly string[]): string[] {
  const taken = new Set(["history"]);
  return names.map((name) => {
    const cleaned = trimApostrophes(name.replace(/[*?:\\/[\]]/g, "_"));
    const fit = (length: number) => trimApostrophes(cleaned.slice(0, length)) || "Sheet";
    let candidate = fit(EXCEL_SHEET_NAME_MAX);
    for (let n = 2; taken.has(candidate.toLowerCase()); n += 1) {
      const suffix = ` (${n})`;
      candidate = `${fit(EXCEL_SHEET_NAME_MAX - suffix.length)}${suffix}`;
    }
    taken.add(candidate.toLowerCase());
    return candidate;
  });
}

/** Point sheet prefixes (`Data!A1`, `'Q1/Q2'!A1`) at their exported names and
 * translate app-only function names for Excel. Text inside string literals is
 * copied unchanged. */
function rewriteFormulaForExcel(formula: string, exportedNames: ReadonlyMap<string, string>): string {
  let out = "";
  let i = 0;
  while (i < formula.length) {
    const ch = formula[i]!;
    if (ch === '"') {
      let end = i + 1;
      while (end < formula.length) {
        if (formula[end] === '"' && formula[end + 1] !== '"') break;
        end += formula[end] === '"' ? 2 : 1;
      }
      out += formula.slice(i, end + 1);
      i = end + 1;
      continue;
    }
    let name: string | null = null;
    let end = i + 1;
    if (ch === "'") {
      let value = "";
      let closed = false;
      while (end < formula.length) {
        if (formula[end] === "'" && formula[end + 1] === "'") {
          value += "'";
          end += 2;
          continue;
        }
        if (formula[end] === "'") {
          end += 1;
          closed = true;
          break;
        }
        value += formula[end];
        end += 1;
      }
      if (!closed) return out + formula.slice(i);
      name = value;
    } else if (/[A-Za-z_]/.test(ch)) {
      name = /^[A-Za-z_][A-Za-z0-9_.]*/.exec(formula.slice(i))![0];
      end = i + name.length;
    }
    const suffix = formula.slice(end);
    const exported = name !== null && /^\s*!/.test(suffix) ? exportedNames.get(name.toLowerCase()) : undefined;
    let replacement = formula.slice(i, end);
    if (exported !== undefined && exported.toLowerCase() !== name!.toLowerCase()) {
      replacement = `'${exported.replace(/'/g, "''")}'`;
    } else if (name?.toLowerCase() === "avg" && /^\s*\(/.test(suffix)) {
      replacement = "AVERAGE";
      end += /^\s*/.exec(suffix)![0].length;
    }
    out += replacement;
    i = end;
  }
  return out;
}

function setCellValue(
  target: ExcelJS.Cell,
  cell: SheetCell,
  render: () => EvaluatedCell,
  exportedNames: ReadonlyMap<string, string>,
): void {
  const cached = renderCell(cell, cell.v);
  const numeric = Number(cell.v);
  const value = cell.fmt?.numFmt === "percent" && cached.numeric && Number.isFinite(numeric)
    ? numeric
    : cell.v;
  if (cell.f !== undefined) {
    // A real Excel formula (exceljs stores the formula without the leading =),
    // plus the cached result so a viewer that does not recompute still shows it.
    target.value = { formula: rewriteFormulaForExcel(cell.f.replace(/^=/, ""), exportedNames), result: value };
  } else {
    target.value = value;
  }
  if (cell.fmt) applyCellStyle(target, cell.fmt, render);
}

async function renderWorkbookXlsx(
  book: Workbook,
): Promise<{ readonly bytes: Buffer | ArrayBuffer; readonly cellsPastFormulaBound: number }> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "UseAgent";
  const evaluation = evaluateWorkbook(book, { maxCellReads: XLSX_EXPORT_MAX_CELL_READS });
  let cellsPastFormulaBound = 0;
  // A cell's computed value or, for a formula past the bound, its stored one.
  const render = (sheetId: string, ref: string, cell: SheetCell): EvaluatedCell => {
    try {
      return evaluation.cell(sheetId, ref);
    } catch (error) {
      if (!(error instanceof FormulaWorkLimitError)) throw error;
      cellsPastFormulaBound += 1;
      return renderCell(cell, cell.v);
    }
  };
  const names = excelSheetNames(book.sheets.map((sheet) => sheet.name));
  // A later sheet wins a name clash, as it does in the formula engine's lookup.
  const exportedNames = new Map(book.sheets.map((sheet, index) => [sheet.name.toLowerCase(), names[index]!]));
  book.sheets.forEach((sheetModel, index) => {
    const sheet = workbook.addWorksheet(names[index]!);
    for (const [ref, cell] of Object.entries(sheetModel.cells)) {
      const position = parseA1(ref);
      if (!position) continue;
      setCellValue(
        sheet.getCell(position.row + 1, position.col + 1),
        cell,
        () => render(sheetModel.id, ref, cell),
        exportedNames,
      );
    }
    for (const [label, px] of Object.entries(sheetModel.colWidths ?? {})) {
      sheet.getColumn(label).width = excelColumnWidth(px);
    }
  });
  return { bytes: await workbook.xlsx.writeBuffer(), cellsPastFormulaBound };
}

export async function renderXlsx(
  state: WorkpieceState,
): Promise<Pick<FormatExport, "bytes" | "cellsPastFormulaBound">> {
  if ("workbook" in state) {
    const { bytes, cellsPastFormulaBound } = await renderWorkbookXlsx(state.workbook);
    return {
      bytes: bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes),
      ...(cellsPastFormulaBound > 0 ? { cellsPastFormulaBound } : {}),
    };
  }
  // A non-spreadsheet state exported to XLSX: one sheet of its flattened text.
  const rows = parseCsv(textForState(state));
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "UseAgent";
  const sheet = workbook.addWorksheet("Sheet 1");
  rows.forEach((row) => {
    sheet.addRow(row);
  });
  const bytes = await workbook.xlsx.writeBuffer();
  return { bytes: bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes) };
}

/** An exceljs ARGB (`FFRRGGBB`) or RGB hex to canonical `#rrggbb`, or undefined. */
function hexFromArgb(argb: unknown): string | undefined {
  if (typeof argb !== "string") return undefined;
  const six = argb.length === 8 ? argb.slice(2) : argb.length === 6 ? argb : "";
  return /^[0-9a-fA-F]{6}$/.test(six) ? `#${six.toLowerCase()}` : undefined;
}

/** Reverse-map an Excel number format code to our bounded canonical set. */
function importNumberFormat(code: string | undefined): SheetNumberFormat | undefined {
  if (!code || code === "General") return undefined;
  if (code.includes("%")) return "percent";
  if (code.includes("$") || code.includes("¤")) return "currency";
  if (code.includes("0.00")) return "0.00";
  if (code === "0" || code === "#,##0") return "0";
  return undefined;
}

function importCellFormat(cell: ExcelJS.Cell): SheetCellFormat | undefined {
  const fmt: {
    bold?: boolean;
    italic?: boolean;
    align?: SheetCellFormat["align"];
    numFmt?: SheetNumberFormat;
    fill?: string;
    color?: string;
  } = {};
  const font = cell.font;
  if (font?.bold) fmt.bold = true;
  if (font?.italic) fmt.italic = true;
  const color = hexFromArgb(font?.color?.argb);
  if (color) fmt.color = color;
  const align = cell.alignment?.horizontal;
  if (align === "left" || align === "center" || align === "right") fmt.align = align;
  const numFmt = importNumberFormat(cell.numFmt);
  if (numFmt) fmt.numFmt = numFmt;
  const rawFill = cell.fill as { pattern?: string; fgColor?: { argb?: string } } | undefined;
  const fill = rawFill?.pattern === "solid" ? hexFromArgb(rawFill.fgColor?.argb) : undefined;
  if (fill) fmt.fill = fill;
  return Object.keys(fmt).length > 0 ? fmt : undefined;
}

/** A formula's cached result, stored like the same value typed into a cell. */
function importFormulaResult(result: unknown): string | number {
  if (result == null) return "";
  if (typeof result === "number" && Number.isFinite(result)) return result;
  if (typeof result === "boolean") return result ? "TRUE" : "FALSE";
  // exceljs reads every result in a date-formatted cell as a date, an invalid one if it cannot.
  if (result instanceof Date) return Number.isNaN(result.getTime()) ? "" : result.toISOString();
  const error = (result as { error?: unknown }).error;
  return stripControl(typeof error === "string" ? error : String(result));
}

function importCellValue(cell: ExcelJS.Cell): { v: string | number; f?: string } | null {
  if (cell.type === ExcelJS.ValueType.Formula) {
    const formula = typeof cell.formula === "string" ? cell.formula : "";
    const v = importFormulaResult(cell.result);
    return formula ? { v, f: `=${formula}` } : { v };
  }
  const value = cell.value;
  if (value == null) return null;
  if (typeof value === "number") return Number.isFinite(value) ? { v: value } : null;
  if (typeof value === "boolean") return { v: value ? "TRUE" : "FALSE" };
  if (value instanceof Date) return { v: value.toISOString() };
  if (typeof value === "string") {
    const text = stripControl(value);
    return text ? { v: text } : null;
  }
  if (typeof value === "object") {
    const rich = value as { richText?: { text?: string }[]; text?: string; error?: string };
    if (Array.isArray(rich.richText)) {
      const text = stripControl(rich.richText.map((part) => part.text ?? "").join(""));
      return text ? { v: text } : null;
    }
    if (typeof rich.text === "string") {
      const text = stripControl(rich.text);
      return text ? { v: text } : null;
    }
    if (typeof rich.error === "string") return { v: stripControl(rich.error) };
  }
  return null;
}

function importWorksheet(sheet: ExcelJS.Worksheet, index: number): Worksheet {
  const cells: Record<string, SheetCell> = {};
  let maxRow = 0;
  let maxCol = 0;
  sheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    if (rowNumber > SHEET_MAX_ROWS) return;
    row.eachCell({ includeEmpty: false }, (cell, colNumber) => {
      if (colNumber > SHEET_MAX_COLS) return;
      const parsed = importCellValue(cell);
      if (!parsed) return;
      const fmt = importCellFormat(cell);
      cells[formatA1(rowNumber - 1, colNumber - 1)] = { ...parsed, ...(fmt ? { fmt } : {}) };
      if (rowNumber - 1 > maxRow) maxRow = rowNumber - 1;
      if (colNumber - 1 > maxCol) maxCol = colNumber - 1;
    });
  });
  const colWidths: Record<string, number> = {};
  sheet.columns?.forEach((column, columnIndex) => {
    if (columnIndex > maxCol || typeof column.width !== "number") return;
    colWidths[columnLabel(columnIndex)] = Math.round(column.width * 7 + 5);
  });
  return {
    id: `sheet-${index + 1}`,
    name: stripControl(sheet.name).slice(0, 128) || `Sheet ${index + 1}`,
    cells,
    rowCount: Math.max(1, Math.min(SHEET_MAX_ROWS, maxRow + 1)),
    colCount: Math.max(1, Math.min(SHEET_MAX_COLS, maxCol + 1)),
    ...(Object.keys(colWidths).length > 0 ? { colWidths } : {}),
  };
}

/** Import an uploaded XLSX into a canonical v2 workbook: every worksheet, cell
 * values, formulas in cells (exceljs preserves the formula string), number
 * formats, bold/italic/align, text/fill colors, and column widths. Charts,
 * pivots, and conditional formatting are dropped (the documented import edge).
 * The result is still funnelled through the shared validator by the caller. */
async function loadExcelJsWorkbook(bytes: Uint8Array): Promise<ExcelJS.Workbook> {
  const workbook = new ExcelJS.Workbook();
  const buffer = Buffer.from(bytes);
  const data = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
  await workbook.xlsx.load(data);
  return workbook;
}

/** ExcelJS 4.4 can throw while reconciling chart-only drawing parts (notably
 * oneCellAnchor charts) even though worksheet cells are valid. The web editor
 * does not represent charts, so remove only drawing/chart relationships from a
 * bounded copy used for import. The original artifact bytes remain immutable. */
async function xlsxWithoutUnsupportedDrawings(
  bytes: Uint8Array,
): Promise<{ readonly bytes: Uint8Array; readonly removedRelationship: boolean }> {
  const zip = await loadBoundedOfficeZip(bytes);
  let removedRelationship = false;
  for (const path of Object.keys(zip.files)) {
    if (/^xl\/(drawings|charts)\//.test(path)) {
      zip.remove(path);
      continue;
    }
    if (/^xl\/worksheets\/sheet\d+\.xml$/.test(path)) {
      const entry = zip.file(path);
      if (!entry) continue;
      const xml = await entry.async("string");
      zip.file(
        path,
        xml
          .replace(/<(?:legacy)?drawing\b[^>]*\/>/g, "")
          .replace(/<legacyDrawingHF\b[^>]*\/>/g, ""),
      );
      continue;
    }
    if (/^xl\/worksheets\/_rels\/sheet\d+\.xml\.rels$/.test(path)) {
      const entry = zip.file(path);
      if (!entry) continue;
      const xml = await entry.async("string");
      const sanitized = xml.replace(
        /<Relationship\b(?=[^>]*\bType="[^"]*\/(?:drawing|chart)")[^>]*\/>/g,
        "",
      );
      if (sanitized !== xml) removedRelationship = true;
      zip.file(
        path,
        sanitized,
      );
    }
  }
  const contentTypes = zip.file("[Content_Types].xml");
  if (contentTypes) {
    const xml = await contentTypes.async("string");
    zip.file(
      "[Content_Types].xml",
      xml.replace(
        /<Override\b(?=[^>]*\bPartName="\/xl\/(?:drawings|charts)\/)[^>]*\/>/g,
        "",
      ),
    );
  }
  return {
    bytes: await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" }),
    removedRelationship,
  };
}

function isExcelJsDrawingReconcileError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  const stack = error instanceof Error ? (error.stack ?? "") : "";
  return (
    /drawing\.anchors|reading ['"]anchors['"]/.test(message) &&
    stack.includes("exceljs/lib/xlsx/xlsx.js")
  );
}

export async function extractXlsxWorkbook(bytes: Uint8Array): Promise<Workbook> {
  await loadBoundedOfficeZip(bytes);
  let workbook: ExcelJS.Workbook;
  try {
    workbook = await loadExcelJsWorkbook(bytes);
  } catch (originalError) {
    if (!isExcelJsDrawingReconcileError(originalError)) throw originalError;
    const sanitized = await xlsxWithoutUnsupportedDrawings(bytes);
    if (!sanitized.removedRelationship) throw originalError;
    try {
      workbook = await loadExcelJsWorkbook(sanitized.bytes);
    } catch (fallbackError) {
      throw new AggregateError(
        [originalError, fallbackError],
        "XLSX drawing fallback could not load the workbook",
      );
    }
  }
  const sheets = workbook.worksheets
    .slice(0, WORKBOOK_MAX_SHEETS)
    .map((sheet, index) => importWorksheet(sheet, index));
  if (sheets.length === 0) {
    sheets.push({ id: "sheet-1", name: "Sheet 1", cells: {}, rowCount: 1, colCount: 1 });
  }
  const result: Workbook = { schemaVersion: 2, sheets, activeSheetId: sheets[0]!.id };
  assertBoundedOfficeOutput(result);
  return result;
}

