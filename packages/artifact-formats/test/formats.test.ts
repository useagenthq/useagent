import { describe, expect, setSystemTime, test } from "bun:test";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import PptxGenJS from "pptxgenjs";
import {
  decodePDFRawStream,
  PDFArray,
  PDFDocument,
  type PDFFont,
  PDFRawStream,
  StandardFonts,
} from "pdf-lib";
import {
  DECK_THEME_PRESETS,
  DEFAULT_DOCUMENT_THEME,
  migrateSlidesToDeck,
  type DeckBlock,
  type PresentationDeck,
  type SheetCell,
  type Workbook,
} from "@useagent/artifact-workspace";
import {
  applyPdfPageOperation,
  ARTIFACT_BUNDLE_CONTENT_TYPE,
  buildArtifactBundle,
  DOCX_CONTENT_TYPE,
  extractDocxText,
  extractPptxDeck,
  extractPptxSlides,
  extractXlsxWorkbook,
  PDF_CONTENT_TYPE,
  pdfPageCount,
  PdfPageOperationError,
  PPTX_CONTENT_TYPE,
  renderArtifactExport,
  UnsupportedPdfUnicodeError,
  XLSX_CONTENT_TYPE,
} from "../src";
import { XLSX_EXPORT_MAX_CELL_READS } from "../src/xlsx";

function pptxTextShape(options: {
  readonly id: number;
  readonly name: string;
  readonly text: string;
  readonly type?: string;
  readonly idx?: string;
  readonly xfrm?: string;
  readonly field?: boolean;
}): string {
  const placeholder = options.type || options.idx
    ? `<p:nvPr><p:ph${options.type ? ` type="${options.type}"` : ""}${options.idx ? ` idx="${options.idx}"` : ""}/></p:nvPr>`
    : "<p:nvPr/>";
  return `<p:sp><p:nvSpPr><p:cNvPr id="${options.id}" name="${options.name}"/><p:cNvSpPr/>${placeholder}</p:nvSpPr>` +
    `<p:spPr>${options.xfrm ?? ""}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>` +
    `<p:txBody><a:bodyPr/><a:lstStyle/><a:p>${options.field ? `<a:fld id="{field-${options.id}}" type="slidenum"><a:rPr lang="en-US"/><a:t>${options.text}</a:t></a:fld>` : `<a:r><a:rPr lang="en-US"/><a:t>${options.text}</a:t></a:r>`}</a:p></p:txBody></p:sp>`;
}

async function placeholderDeckFixture(): Promise<Uint8Array> {
  const pptx = new PptxGenJS();
  pptx.defineLayout({ name: "DECK", width: 10, height: 5.625 });
  pptx.layout = "DECK";
  pptx.addSlide().addText("Fixture seed", { x: 1, y: 1, w: 2, h: 1 });
  const written = await pptx.write({ outputType: "nodebuffer" });
  const zip = await JSZip.loadAsync(written);

  const inheritedGeometry = '<a:xfrm><a:off x="914400" y="514350"/><a:ext cx="7315200" cy="1028700"/></a:xfrm>';
  const typeGeometry = '<a:xfrm><a:off x="1828800" y="1543050"/><a:ext cx="5486400" cy="2057400"/></a:xfrm>';
  const masterGeometry = '<a:xfrm><a:off x="1371600" y="2057400"/><a:ext cx="6400800" cy="1543050"/></a:xfrm>';
  const unchangedGeometry = '<a:xfrm><a:off x="457200" y="257175"/><a:ext cx="1828800" cy="514350"/></a:xfrm>';
  const slideOffsetOnly = '<a:xfrm><a:off x="2743200" y="1028700"/></a:xfrm>';
  const layoutExtentOnly = '<a:xfrm><a:ext cx="3657600" cy="514350"/></a:xfrm>';

  zip.file("ppt/slides/slide1.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree>
      ${pptxTextShape({ id: 2, name: "Title", text: "Inherited title", type: "title", idx: "1" })}
      ${pptxTextShape({ id: 3, name: "Body", text: "Inherited body", type: "body", idx: "2" })}
      ${pptxTextShape({ id: 4, name: "Subtitle", text: "Master subtitle", type: "subTitle", idx: "3" })}
      ${pptxTextShape({ id: 5, name: "Default body", text: "Default body text", type: "body", idx: "4" })}
      ${pptxTextShape({ id: 6, name: "Plain text", text: "Plain shape", xfrm: unchangedGeometry })}
      ${pptxTextShape({ id: 7, name: "Partial geometry", text: "Partial placeholder", type: "obj", idx: "5", xfrm: slideOffsetOnly })}
      ${pptxTextShape({ id: 8, name: "Centered title", text: "Centered title text", type: "ctrTitle", idx: "6" })}
      ${pptxTextShape({ id: 9, name: "Placed placeholder", text: "Placed placeholder text", type: "body", idx: "7", xfrm: unchangedGeometry })}
    </p:spTree></p:cSld></p:sld>`);
  zip.file("ppt/slides/_rels/slide1.xml.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>`);
  zip.file("ppt/slideLayouts/slideLayout1.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree>
      ${pptxTextShape({ id: 2, name: "Index match", text: "Click to add index prompt", type: "body", idx: "1", xfrm: inheritedGeometry })}
      ${pptxTextShape({ id: 3, name: "Type match", text: "Click to add title", type: "title", idx: "10", xfrm: typeGeometry })}
      ${pptxTextShape({ id: 4, name: "Master fallback", text: "Click to add subtitle", type: "subTitle", idx: "3" })}
      ${pptxTextShape({ id: 5, name: "Default fallback", text: "Click to add text", type: "body", idx: "4" })}
      ${pptxTextShape({ id: 6, name: "Partial fallback", text: "Click to add object", type: "obj", idx: "5", xfrm: layoutExtentOnly })}
    </p:spTree></p:cSld></p:sldLayout>`);
  zip.file("ppt/slideLayouts/_rels/slideLayout1.xml.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>`);
  zip.file("ppt/slideMasters/slideMaster1.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree>
      ${pptxTextShape({ id: 2, name: "Master subtitle", text: "Click to add master subtitle", type: "subTitle", idx: "30", xfrm: masterGeometry })}
      ${pptxTextShape({ id: 3, name: "Master default", text: "Click to add master text", type: "body", idx: "4" })}
    </p:spTree></p:cSld></p:sldMaster>`);

  expect(zip.file("ppt/slides/slide1.xml")).not.toBeNull();
  expect(zip.file("ppt/slideLayouts/slideLayout1.xml")).not.toBeNull();
  expect(zip.file("ppt/slideMasters/slideMaster1.xml")).not.toBeNull();
  return zip.generateAsync({ type: "uint8array" });
}

async function placeholderRevisionDeckFixture(): Promise<Uint8Array> {
  const pptx = new PptxGenJS();
  pptx.defineLayout({ name: "DECK", width: 10, height: 5.625 });
  pptx.layout = "DECK";
  pptx.addSlide().addText("Fixture seed", { x: 1, y: 1, w: 2, h: 1 });
  const written = await pptx.write({ outputType: "nodebuffer" });
  const zip = await JSZip.loadAsync(written);

  const masterBodyGeometry = '<a:xfrm><a:off x="1828800" y="1028700"/><a:ext cx="5486400" cy="1543050"/></a:xfrm>';
  const footerGeometry = '<a:xfrm><a:off x="457200" y="257175"/><a:ext cx="1828800" cy="514350"/></a:xfrm>';
  const slideNumberGeometry = '<a:xfrm><a:off x="7315200" y="4629150"/><a:ext cx="914400" cy="257175"/></a:xfrm>';
  const ownSlideNumberGeometry = '<a:xfrm><a:off x="457200" y="257175"/><a:ext cx="1828800" cy="514350"/></a:xfrm>';
  const slideOffsetOnly = '<a:xfrm><a:off x="2743200" y="1028700"/></a:xfrm>';

  const slideXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree>
      ${pptxTextShape({ id: 2, name: "Offset only", text: "Offset only default", type: "body", idx: "99", xfrm: slideOffsetOnly })}
      ${pptxTextShape({ id: 3, name: "Object master body", text: "Object master body", idx: "7" })}
      ${pptxTextShape({ id: 4, name: "Subtitle master body", text: "Subtitle master body", type: "subTitle", idx: "8" })}
      ${pptxTextShape({ id: 5, name: "Subtitle avoids footer", text: "Subtitle avoids footer", type: "subTitle", idx: "3" })}
      ${pptxTextShape({ id: 6, name: "Inherited slide number", text: "3", type: "sldNum", idx: "4", field: true })}
      ${pptxTextShape({ id: 7, name: "Own slide number", text: "4", type: "sldNum", idx: "5", xfrm: ownSlideNumberGeometry, field: true })}
      ${pptxTextShape({ id: 8, name: "Ambiguous object", text: "Ambiguous object default", type: "obj", idx: "404" })}
    </p:spTree></p:cSld></p:sld>`;
  const slideRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>`;
  zip.file("ppt/slides/slide1.xml", slideXml);
  zip.file("ppt/slides/_rels/slide1.xml.rels", slideRels);
  zip.file("ppt/slideLayouts/slideLayout1.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree>
      ${pptxTextShape({ id: 2, name: "First object", text: "Object prompt", idx: "7" })}
      ${pptxTextShape({ id: 3, name: "Second object", text: "Second object prompt", type: "obj", idx: "70" })}
      ${pptxTextShape({ id: 4, name: "Subtitle", text: "Subtitle prompt", type: "subTitle", idx: "8" })}
      ${pptxTextShape({ id: 5, name: "Same index subtitle", text: "Same index prompt", type: "subTitle", idx: "3" })}
      ${pptxTextShape({ id: 6, name: "Slide number", text: "Slide number prompt", type: "sldNum", idx: "4", xfrm: slideNumberGeometry })}
    </p:spTree></p:cSld></p:sldLayout>`);
  zip.file("ppt/slideLayouts/_rels/slideLayout1.xml.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>`);
  zip.file("ppt/slideMasters/slideMaster1.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree>
      ${pptxTextShape({ id: 2, name: "Master body", text: "Master body prompt", type: "body", idx: "200", xfrm: masterBodyGeometry })}
      ${pptxTextShape({ id: 3, name: "Master footer", text: "Master footer prompt", type: "ftr", idx: "3", xfrm: footerGeometry })}
    </p:spTree></p:cSld></p:sldMaster>`);

  expect(zip.file("ppt/slides/slide1.xml")).not.toBeNull();
  expect(zip.file("ppt/slideLayouts/slideLayout1.xml")).not.toBeNull();
  expect(zip.file("ppt/slideMasters/slideMaster1.xml")).not.toBeNull();
  return zip.generateAsync({ type: "uint8array" });
}

async function withZipStringReadSpy<T>(
  partPath: string,
  onRead: (readCount: number) => void | never,
  run: () => Promise<T>,
): Promise<T> {
  type ZipFileMethod = (this: JSZip, ...args: unknown[]) => unknown;
  const prototype = JSZip.prototype as unknown as { file: ZipFileMethod };
  const originalFile = prototype.file;
  const wrappedEntries = new WeakSet<object>();
  let readCount = 0;
  prototype.file = function (this: JSZip, ...args: unknown[]): unknown {
    const result = originalFile.apply(this, args);
    if (args.length !== 1 || args[0] !== partPath || !result) return result;
    const entry = result as { async: (type: string) => Promise<unknown> };
    if (wrappedEntries.has(entry)) return entry;
    wrappedEntries.add(entry);
    const originalAsync = entry.async.bind(entry);
    entry.async = async (type: string): Promise<unknown> => {
      if (type === "string") {
        readCount += 1;
        onRead(readCount);
      }
      return originalAsync(type);
    };
    return entry;
  };
  try {
    return await run();
  } finally {
    prototype.file = originalFile;
  }
}

describe("artifact native formats", () => {
  test("preserves literal HTML entity text in document text exports", async () => {
    const output = await renderArtifactExport({
      document: {
        schemaVersion: 2,
        html: "<p>&amp;lt;b&amp;gt; / &amp;quot;<br>&amp; &lt;</p>",
        theme: DEFAULT_DOCUMENT_THEME,
      },
    }, "text");

    expect(new TextDecoder().decode(output.bytes)).toBe("&lt;b&gt; / &quot;\n& <");
  });

  test("renders and extracts DOCX text", async () => {
    const output = await renderArtifactExport({ text: "# Brief\n\nHello Loop" }, "docx");
    expect(output.contentType).toBe(DOCX_CONTENT_TYPE);
    expect(output.bytes.byteLength).toBeGreaterThan(1_000);
    expect(await extractDocxText(output.bytes)).toContain("Hello Loop");
  });

  test("renders plain-text line breaks as DOCX breaks", async () => {
    const output = await renderArtifactExport(
      { text: "OPEN_CODE_QA\r\nCopper Δ Finch\r\n\r\nTail" },
      "docx",
    );
    const zip = await JSZip.loadAsync(output.bytes);
    const document = await zip.file("word/document.xml")?.async("string") ?? "";

    expect(document.match(/<w:p(?:\s|>)/g)).toHaveLength(2);
    expect(document.match(/<w:br\/>/g)).toHaveLength(1);
    expect(document).not.toContain("\r");
  });

  test("renders a workbook to XLSX faithfully: sheet names, a formula, a numFmt, bold + fill", async () => {
    const workbook: Workbook = {
      schemaVersion: 2,
      activeSheetId: "sheet-1",
      sheets: [
        {
          id: "sheet-1",
          name: "Summary",
          rowCount: 4,
          colCount: 2,
          colWidths: { A: 160 },
          cells: {
            A1: { v: "Region", fmt: { bold: true, fill: "#dbeafe" } },
            B1: { v: "Pipeline", fmt: { bold: true } },
            A2: { v: "APAC" },
            B2: { v: 1200000, fmt: { numFmt: "currency" } },
            A3: { v: "EMEA" },
            B3: { v: 980000, fmt: { numFmt: "currency" } },
            A4: { v: "Total" },
            // A real formula cell with a cached result.
            B4: { v: 2180000, f: "=SUM(B2:B3)" },
          },
        },
        { id: "sheet-2", name: "Data", rowCount: 1, colCount: 1, cells: { A1: { v: "raw" } } },
      ],
    };

    const output = await renderArtifactExport({ workbook }, "xlsx");
    expect(output.contentType).toBe(XLSX_CONTENT_TYPE);

    // Byte-open the XLSX and inspect the real cell structure exceljs wrote.
    const reloaded = new ExcelJS.Workbook();
    const buffer = Buffer.from(output.bytes);
    await reloaded.xlsx.load(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength));
    expect(reloaded.creator).toBe("UseAgent");
    expect(reloaded.worksheets.map((sheet) => sheet.name)).toEqual(["Summary", "Data"]);
    const summary = reloaded.getWorksheet("Summary")!;
    expect(summary.getCell("B4").formula).toBe("SUM(B2:B3)"); // a real formula, not text
    expect(summary.getCell("B2").numFmt).toContain("$"); // currency number format
    expect(summary.getCell("A1").font?.bold).toBe(true); // bold header cell
    const fill = summary.getCell("A1").fill as { fgColor?: { argb?: string } };
    expect(fill.fgColor?.argb).toBe("FFDBEAFE"); // cell fill color
    expect(summary.getColumn(1).width).toBeGreaterThan(0); // column width applied

    // Round-trips back into the canonical workbook through import.
    const imported = await extractXlsxWorkbook(output.bytes);
    expect(imported.sheets.map((sheet) => sheet.name)).toEqual(["Summary", "Data"]);
    const cells = imported.sheets[0]!.cells;
    expect(cells.B4?.f).toBe("=SUM(B2:B3)");
    expect(cells.A1?.fmt?.bold).toBe(true);
    expect(cells.A1?.fmt?.fill).toBe("#dbeafe");
    expect(cells.B2?.fmt?.numFmt).toBe("currency");

    // The CSV canonical export downgrades the active sheet to values.
    const csv = await renderArtifactExport({ workbook }, "csv");
    expect(new TextDecoder().decode(csv.bytes)).toContain("APAC,1200000");
  });

  test("exports sheet names Excel forbids and points formulas at the exported names", async () => {
    const sheet = (id: string, name: string, cells: Workbook["sheets"][number]["cells"] = {}) => ({
      id,
      name,
      rowCount: 1,
      colCount: 1,
      cells,
    });
    const workbook: Workbook = {
      schemaVersion: 2,
      activeSheetId: "sheet-1",
      sheets: [
        sheet("sheet-1", "Summary", {
          A1: { v: 3, f: "='Q1/Q2'!A1 + 'Budget: 2026'!A1 + Summary!B1" },
          // The string literal keeps the old name; PLAN resolves to the later
          // "PLAN" sheet, as in the formula engine.
          A2: { v: "Q1/Q2!A1", f: "=IF(Plan!A1 > 0, \"Q1/Q2!A1\", PLAN!A1)" },
        }),
        sheet("sheet-2", "Q1/Q2", { A1: { v: 1 } }),
        sheet("sheet-3", "Budget: 2026", { A1: { v: 2 } }),
        sheet("sheet-4", "Plan"),
        sheet("sheet-5", "PLAN"),
      ],
    };

    const output = await renderArtifactExport({ workbook }, "xlsx");
    const reloaded = new ExcelJS.Workbook();
    const buffer = Buffer.from(output.bytes);
    await reloaded.xlsx.load(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength));

    expect(reloaded.worksheets.map((ws) => ws.name)).toEqual([
      "Summary",
      "Q1_Q2",
      "Budget_ 2026",
      "Plan",
      "PLAN (2)",
    ]);
    const summary = reloaded.getWorksheet("Summary")!;
    expect(summary.getCell("A1").formula).toBe("'Q1_Q2'!A1 + 'Budget_ 2026'!A1 + Summary!B1");
    expect(summary.getCell("A2").formula).toBe("IF('PLAN (2)'!A1 > 0, \"Q1/Q2!A1\", 'PLAN (2)'!A1)");
  });

  test("rewrites an exported sheet name after a doubled apostrophe", async () => {
    const workbook: Workbook = {
      schemaVersion: 2,
      activeSheetId: "summary",
      sheets: [
        {
          id: "summary",
          name: "Summary",
          rowCount: 1,
          colCount: 1,
          cells: { A1: { v: 42, f: "='O''Brien/Q1'!A1*2" } },
        },
        {
          id: "data",
          name: "O'Brien/Q1",
          rowCount: 1,
          colCount: 1,
          cells: { A1: { v: 21 } },
        },
      ],
    };

    const output = await renderArtifactExport({ workbook }, "xlsx");
    const reloaded = new ExcelJS.Workbook();
    const buffer = Buffer.from(output.bytes);
    await reloaded.xlsx.load(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength));

    expect(reloaded.getWorksheet("Summary")!.getCell("A1").formula).toBe("'O''Brien_Q1'!A1*2");
  });

  test("copies the remainder of an unterminated quoted sheet name unchanged", async () => {
    const workbook: Workbook = {
      schemaVersion: 2,
      activeSheetId: "summary",
      sheets: [
        {
          id: "summary",
          name: "Summary",
          rowCount: 1,
          colCount: 1,
          cells: { A1: { v: 1, f: "='O''Brien/Q1!A1" } },
        },
        {
          id: "data",
          name: "O'Brien/Q1",
          rowCount: 1,
          colCount: 1,
          cells: { A1: { v: 1 } },
        },
      ],
    };

    const output = await renderArtifactExport({ workbook }, "xlsx");
    const reloaded = new ExcelJS.Workbook();
    const buffer = Buffer.from(output.bytes);
    await reloaded.xlsx.load(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength));

    expect(reloaded.getWorksheet("Summary")!.getCell("A1").formula).toBe("'O''Brien/Q1!A1");
  });

  test("copies an unchanged sheet name after a doubled apostrophe and resumes formula translation", async () => {
    const workbook: Workbook = {
      schemaVersion: 2,
      activeSheetId: "data",
      sheets: [{
        id: "data",
        name: "O'Brien",
        rowCount: 2,
        colCount: 2,
        cells: {
          A1: { v: 2 },
          A2: { v: 4 },
          B1: { v: 3, f: "=AVG('O''Brien'!A1:A2)" },
        },
      }],
    };

    const output = await renderArtifactExport({ workbook }, "xlsx");
    const reloaded = new ExcelJS.Workbook();
    const buffer = Buffer.from(output.bytes);
    await reloaded.xlsx.load(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength));

    expect(reloaded.getWorksheet("O'Brien")!.getCell("B1").formula).toBe("AVERAGE('O''Brien'!A1:A2)");
  });

  test("exports AVG formulas as Excel AVERAGE formulas without changing literals or sheet names", async () => {
    const workbook: Workbook = {
      schemaVersion: 2,
      activeSheetId: "summary",
      sheets: [
        {
          id: "summary",
          name: "Summary",
          rowCount: 3,
          colCount: 2,
          cells: {
            A1: { v: 2 },
            A2: { v: 4 },
            B1: { v: 3, f: "=aVg \t(A1:A2)" },
            B2: { v: "AVG(A1:A2)", f: "='AVG'!A1 + AVG!A1 + AVG(A1:A2) + \"AVG(A1:A2)\"" },
            B3: { v: 6, f: "=SUM \t(A1:A2)" },
          },
        },
        { id: "avg", name: "AVG", rowCount: 1, colCount: 1, cells: { A1: { v: 1 } } },
      ],
    };

    const output = await renderArtifactExport({ workbook }, "xlsx");
    const reloaded = new ExcelJS.Workbook();
    const buffer = Buffer.from(output.bytes);
    const bytes = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
    await reloaded.xlsx.load(bytes as unknown as Parameters<typeof reloaded.xlsx.load>[0]);

    const summary = reloaded.getWorksheet("Summary")!;
    expect(summary.getCell("B1").formula).toBe("AVERAGE(A1:A2)");
    expect(summary.getCell("B2").formula).toBe("'AVG'!A1 + AVG!A1 + AVERAGE(A1:A2) + \"AVG(A1:A2)\"");
    expect(summary.getCell("B3").formula).toBe("SUM \t(A1:A2)");
  });

  test("exports percent cells with Excel formats that match the app display", async () => {
    const percent = { numFmt: "percent" as const };
    const workbook: Workbook = {
      schemaVersion: 2,
      activeSheetId: "sheet-1",
      sheets: [{
        id: "sheet-1",
        name: "Percents",
        rowCount: 14,
        colCount: 1,
        cells: {
          A1: { v: 0.5, fmt: percent },
          A2: { v: 0.555, fmt: percent },
          A3: { v: 0.5555, fmt: percent },
          A4: { v: 0.29, fmt: percent },
          A5: { v: -0.5, fmt: percent },
          A6: { v: "-0.555", fmt: percent },
          A7: { v: 0.5, f: "=0.555", fmt: percent },
          A8: { v: "", f: "=1/2", fmt: percent },
          A9: { v: "0.555", f: "=0.5555", fmt: percent },
          A10: { v: 0.5, f: '=\"not a number\"', fmt: percent },
          A11: { v: 0.5, f: "=1/0", fmt: percent },
          A12: { v: "not a number", fmt: percent },
          A13: { v: "#DIV/0!", fmt: percent },
          A14: { v: "1e400", fmt: percent },
        },
      }],
    };

    const output = await renderArtifactExport({ workbook }, "xlsx");
    const reloaded = new ExcelJS.Workbook();
    const buffer = Buffer.from(output.bytes);
    const bytes = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
    await reloaded.xlsx.load(bytes as unknown as Parameters<typeof reloaded.xlsx.load>[0]);

    const sheet = reloaded.getWorksheet("Percents")!;
    expect(sheet.getCell("A1").numFmt).toBe("0%");
    expect(sheet.getCell("A2").numFmt).toBe("0.0%");
    expect(sheet.getCell("A3").numFmt).toBe("0.00%");
    expect(sheet.getCell("A4").numFmt).toBe("0%");
    expect(sheet.getCell("A5").numFmt).toBe("0%");
    expect(sheet.getCell("A6").value).toBe(-0.555);
    expect(sheet.getCell("A6").numFmt).toBe("0.0%");
    expect(sheet.getCell("A7").result).toBe(0.5);
    expect(sheet.getCell("A7").numFmt).toBe("0.0%");
    expect(sheet.getCell("A8").result).toBeUndefined();
    expect(sheet.getCell("A8").numFmt).toBe("0%");
    expect(sheet.getCell("A9").result).toBe(0.555);
    expect(sheet.getCell("A9").numFmt).toBe("0.00%");
    expect(sheet.getCell("A10").result).toBe(0.5);
    expect(sheet.getCell("A10").numFmt).toBe("0.00%");
    expect(sheet.getCell("A11").result).toBe(0.5);
    expect(sheet.getCell("A11").numFmt).toBe("0.00%");
    expect(sheet.getCell("A12").value).toBe("not a number");
    expect(sheet.getCell("A12").numFmt).toBe("0.00%");
    expect(sheet.getCell("A13").value).toBe("#DIV/0!");
    expect(sheet.getCell("A13").numFmt).toBe("0.00%");
    expect(sheet.getCell("A14").value).toBe("1e400");
    expect(sheet.getCell("A14").numFmt).toBe("0.00%");
  });

  test("computes only the formulas a format needs, and stops at the export's work bound", async () => {
    // 100 sums of 200,000 cells each in 4 KB of workbook: 20 million reads held export for seconds.
    const sums = (cell: SheetCell): Record<string, SheetCell> =>
      Object.fromEntries(Array.from({ length: 100 }, (_, index) => [`GW${index + 1}`, cell]));
    const percent = { numFmt: "percent" as const };
    const exportSums = async (cells: Record<string, SheetCell>) => {
      const workbook: Workbook = {
        schemaVersion: 2,
        activeSheetId: "sums",
        sheets: [{ id: "sums", name: "Sums", rowCount: 1000, colCount: 205, cells }],
      };
      const output = await renderArtifactExport({ workbook }, "xlsx");
      const reloaded = new ExcelJS.Workbook();
      const buffer = Buffer.from(output.bytes);
      const bytes = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
      await reloaded.xlsx.load(bytes as unknown as Parameters<typeof reloaded.xlsx.load>[0]);
      return { output, sheet: reloaded.getWorksheet("Sums")! };
    };

    // No format needs the plain sums, so none is computed and the percent one after them still is.
    const plain = await exportSums({
      ...sums({ v: "", f: "=SUM(A1:GR1000)" }),
      GW101: { v: 0.555, f: "=SUM(A1:GR1000)", fmt: percent },
    });
    expect(plain.output.cellsPastFormulaBound).toBeUndefined();
    expect(plain.sheet.getCell("GW101").numFmt).toBe("0%");

    // Each sum reads its own cell and 200,000 more: the bound computes this many, then stops.
    const computed = Math.floor(XLSX_EXPORT_MAX_CELL_READS / 200_001);
    const bounded = await exportSums(sums({ v: 0.555, f: "=SUM(A1:GR1000)", fmt: percent }));
    expect(bounded.output.cellsPastFormulaBound).toBe(100 - computed);
    // A computed sum of blanks is 0 ("0%"); past the bound the stored 0.555 ("55.5%") sets the format.
    expect(bounded.sheet.getCell(`GW${computed}`).numFmt).toBe("0%");
    expect(bounded.sheet.getCell(`GW${computed + 1}`).numFmt).toBe("0.0%");
    expect(bounded.sheet.getCell("GW100").numFmt).toBe("0.0%");
    for (let row = 1; row <= 100; row += 1) {
      expect(bounded.sheet.getCell(`GW${row}`).formula).toBe("SUM(A1:GR1000)");
    }
  });

  test("exports percent formulas that name cells past any sheet instead of never finishing", async () => {
    // A column label of 300 letters, or a row of 400 digits, parses to Infinity;
    // one of 30 letters is a finite column past 2^53, where adding one changes nothing.
    const column = "Z".repeat(300);
    const row = "9".repeat(400);
    const far = "Z".repeat(30);
    const formulas = [
      `${column}1`,
      `${column}1=0`,
      `SUM(${column}1:${column}1)`,
      `SUM(A${row}:A${row})`,
      `SUM(${far}1:${far}1)`,
    ];
    const workbook: Workbook = {
      schemaVersion: 2,
      activeSheetId: "edge",
      sheets: [{
        id: "edge",
        name: "Edge",
        rowCount: formulas.length,
        colCount: 1,
        cells: Object.fromEntries(formulas.map((formula, index) => [
          `A${index + 1}`,
          { v: "", f: `=${formula}`, fmt: { numFmt: "percent" as const } },
        ])),
      }],
    };

    const output = await renderArtifactExport({ workbook }, "xlsx");
    const reloaded = new ExcelJS.Workbook();
    const buffer = Buffer.from(output.bytes);
    const bytes = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
    await reloaded.xlsx.load(bytes as unknown as Parameters<typeof reloaded.xlsx.load>[0]);
    const sheet = reloaded.getWorksheet("Edge")!;
    formulas.forEach((formula, index) => expect(sheet.getCell(`A${index + 1}`).formula).toBe(formula));
  });

  test("exports a megabyte of references to a far column without rebuilding its long label", async () => {
    // 123 percent formulas of 35 comparisons each with a 218-letter column: few
    // reads, but building that A1 on every read held export for over a second.
    const ref = `${"O".repeat(218)}1`;
    const formula = `=${Array.from({ length: 35 }, () => `IF(${ref}=0,1,0)`).join("+")}`;
    const workbook: Workbook = {
      schemaVersion: 2,
      activeSheetId: "far",
      sheets: [{
        id: "far",
        name: "Far",
        rowCount: 123,
        colCount: 1,
        cells: Object.fromEntries(Array.from({ length: 123 }, (_, index) => [
          `A${index + 1}`,
          { v: "", f: formula, fmt: { numFmt: "percent" as const } },
        ])),
      }],
    };

    const started = performance.now();
    const output = await renderArtifactExport({ workbook }, "xlsx");
    // About 40 ms here; the bound is generous so a slow machine never flakes.
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(output.cellsPastFormulaBound).toBeUndefined();
  });

  test("counts a long text toward the work bound each time a percent formula reads it", async () => {
    // 120 formulas each read one 8,192-character text 1,800 times: few reads, much scanning.
    const references = Array.from({ length: 1_800 }, () => "A1").join(",");
    const workbook: Workbook = {
      schemaVersion: 2,
      activeSheetId: "text",
      sheets: [{
        id: "text",
        name: "Text",
        rowCount: 120,
        colCount: 2,
        cells: {
          A1: { v: `${"1".repeat(8_191)}x` },
          ...Object.fromEntries(Array.from({ length: 120 }, (_, index) => [
            `B${index + 1}`,
            { v: "", f: `=SUM(${references})`, fmt: { numFmt: "percent" as const } },
          ])),
        },
      }],
    };

    const output = await renderArtifactExport({ workbook }, "xlsx");
    // Each formula costs its own read and 1,800 reads of 1 + 8,192 / 64 each.
    const computed = Math.floor(XLSX_EXPORT_MAX_CELL_READS / (1 + 1_800 * (1 + 8_192 / 64)));
    expect(output.cellsPastFormulaBound).toBe(120 - computed);
  });

  test("keeps exported sheet names within 31 characters, unique and free of edge apostrophes", async () => {
    const long = "Quarterly revenue by region and channel";
    const names = [long, `${long} (draft)`, "'Notes'", "''", "History", "Sheet"];
    const workbook: Workbook = {
      schemaVersion: 2,
      activeSheetId: "sheet-1",
      sheets: names.map((name, index) => ({ id: `sheet-${index + 1}`, name, rowCount: 1, colCount: 1, cells: {} })),
    };

    const output = await renderArtifactExport({ workbook }, "xlsx");
    const reloaded = new ExcelJS.Workbook();
    const buffer = Buffer.from(output.bytes);
    await reloaded.xlsx.load(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength));

    expect(reloaded.worksheets.map((ws) => ws.name)).toEqual([
      "Quarterly revenue by region and",
      "Quarterly revenue by region (2)",
      "Notes",
      "Sheet",
      "History (2)",
      "Sheet (2)",
    ]);
  });

  test("brands text-only XLSX exports with the UseAgent creator", async () => {
    const output = await renderArtifactExport({ text: "Region,Pipeline\nAPAC,1200000" }, "xlsx");
    const reloaded = new ExcelJS.Workbook();
    const buffer = Buffer.from(output.bytes);
    await reloaded.xlsx.load(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength));

    expect(reloaded.creator).toBe("UseAgent");
  });

  test("imports worksheet cells when an unsupported chart drawing is present", async () => {
    const output = await renderArtifactExport(
      { workbook: {
        schemaVersion: 2,
        activeSheetId: "sheet-1",
        sheets: [{
          id: "sheet-1",
          name: "Budget",
          rowCount: 2,
          colCount: 2,
          cells: { A1: { v: "Quarter" }, B1: { v: "Revenue" }, A2: { v: "Q1" }, B2: { v: 4200 } },
        }],
      } },
      "xlsx",
    );
    const zip = await JSZip.loadAsync(output.bytes);
    const sheetPath = "xl/worksheets/sheet1.xml";
    const sheet = await zip.file(sheetPath)!.async("string");
    zip.file(
      sheetPath,
      sheet.replace(
        "</worksheet>",
        '<drawing xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:id="rId1"/></worksheet>',
      ),
    );
    zip.file(
      "xl/worksheets/_rels/sheet1.xml.rels",
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="/xl/drawings/drawing1.xml" Id="rId1"/></Relationships>',
    );
    zip.file(
      "xl/drawings/drawing1.xml",
      '<wsDr xmlns="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"><oneCellAnchor><from><col>0</col><colOff>0</colOff><row>4</row><rowOff>0</rowOff></from><ext cx="4680000" cy="2520000"/><graphicFrame><nvGraphicFramePr><cNvPr id="1" name="Chart 1"/><cNvGraphicFramePr/></nvGraphicFramePr><xfrm/><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:id="rId1"/></a:graphicData></a:graphic></graphicFrame><clientData/></oneCellAnchor></wsDr>',
    );
    zip.file(
      "xl/drawings/_rels/drawing1.xml.rels",
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="/xl/charts/chart1.xml" Id="rId1"/></Relationships>',
    );
    const chartWorkbook = await zip.generateAsync({ type: "uint8array" });
    const direct = new ExcelJS.Workbook();
    const buffer = Buffer.from(chartWorkbook);
    await expect(
      direct.xlsx.load(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength)),
    ).rejects.toThrow(/anchors/);

    const imported = await extractXlsxWorkbook(chartWorkbook);
    expect(imported.sheets[0]?.cells.A1?.v).toBe("Quarter");
    expect(imported.sheets[0]?.cells.B2?.v).toBe(4200);
  });

  test("renders a themed deck to PPTX: slide count, text runs, background fill, shape, notes", async () => {
    // Sky preset carries a gradient background (start #1d5fd0); the export maps a
    // gradient to a solid slide fill of its start color.
    const base = migrateSlidesToDeck(
      [
        { title: "Release", body: "Ship it", notes: "Check metrics" },
        { title: "Metrics", body: "All green" },
      ],
      DECK_THEME_PRESETS.find((preset) => preset.id === "sky")!.theme,
    );
    const shape: DeckBlock = {
      id: "s1-shape",
      type: "shape",
      x: 8,
      y: 82,
      w: 30,
      h: 6,
      content: "",
      style: { fill: "#ffd166", radius: 8 },
    };
    const deck: PresentationDeck = {
      ...base,
      slides: base.slides.map((slide, index) =>
        index === 0 ? { ...slide, blocks: [...slide.blocks, shape] } : slide
      ),
    };

    const output = await renderArtifactExport({ deck }, "pptx");
    expect(output.contentType).toBe(PPTX_CONTENT_TYPE);

    // Byte-open the PPTX (a zip) and inspect the slide XML the deck produced.
    const zip = await JSZip.loadAsync(output.bytes);
    const slideNames = Object.keys(zip.files).filter((name) =>
      /^ppt\/slides\/slide\d+\.xml$/.test(name)
    );
    expect(slideNames.length).toBe(2); // one slide per deck slide

    const slide1 = (await zip.file("ppt/slides/slide1.xml")?.async("string")) ?? "";
    expect(slide1).toContain("<a:t>Release</a:t>"); // heading text run present
    expect(slide1).toContain("<a:t>Ship it</a:t>"); // body text run present
    // Background fill is set from the theme (gradient start color, upper-cased).
    expect(slide1).toMatch(/<p:bg>[\s\S]*<a:srgbClr val="1D5FD0"/);
    expect(slide1).toContain('<a:srgbClr val="FFD166"'); // shape fill color

    // Round-trips back to title/body through extraction.
    const slides = await extractPptxSlides(output.bytes);
    expect(slides[0]).toMatchObject({ title: "Release" });
    expect(slides[0]?.body).toContain("Ship it");

    // Speaker notes survive as a notes slide.
    expect(Object.keys(zip.files).some((name) => /notesSlide\d+\.xml$/.test(name))).toBe(true);
  });

  test("exports unstyled deck text at the editor defaults and preserves explicit font sizes", async () => {
    const deck: PresentationDeck = {
      schemaVersion: 2,
      theme: DECK_THEME_PRESETS[0]!.theme,
      slides: [{
        id: "slide-1",
        blocks: [
          { id: "heading", type: "heading", x: 5, y: 5, w: 90, h: 20, content: "Default heading" },
          { id: "text", type: "text", x: 5, y: 30, w: 90, h: 20, content: "Default text" },
          {
            id: "explicit",
            type: "text",
            x: 5,
            y: 55,
            w: 90,
            h: 20,
            content: "Explicit text",
            style: { fontSize: 32 },
          },
        ],
      }],
    };

    const output = await renderArtifactExport({ deck }, "pptx");
    const zip = await JSZip.loadAsync(output.bytes);
    const slideFile = zip.file("ppt/slides/slide1.xml");
    expect(slideFile).not.toBeNull();
    const slideXml = await slideFile!.async("string");

    expect(slideXml).toContain("<a:t>Default heading</a:t>");
    expect(slideXml).toContain("<a:t>Default text</a:t>");
    expect(slideXml).toContain("<a:t>Explicit text</a:t>");
    const runs = slideXml.match(/<a:r>[\s\S]*?<\/a:r>/g) ?? [];
    const headingRun = runs.find((run) => run.includes("<a:t>Default heading</a:t>"));
    const textRun = runs.find((run) => run.includes("<a:t>Default text</a:t>"));
    const explicitRun = runs.find((run) => run.includes("<a:t>Explicit text</a:t>"));
    expect(headingRun).toBeDefined();
    expect(textRun).toBeDefined();
    expect(explicitRun).toBeDefined();

    const runSize = (run: string): string | undefined => /<a:rPr[^>]*\bsz="(\d+)"/.exec(run)?.[1];
    expect(runSize(headingRun!)).toBe("3600");
    expect(runSize(textRun!)).toBe("1650");
    expect(runSize(explicitRun!)).toBe("1200");
  });

  test("renders supported PDF text into the PDF content stream", async () => {
    const output = await renderArtifactExport({ pdfText: "Quarterly report" }, "pdf");
    expect(output.contentType).toBe(PDF_CONTENT_TYPE);
    expect(await decodedPdfStreams(output.bytes)).toContain(
      "<517561727465726C79207265706F7274> Tj",
    );

    const canonical = await renderArtifactExport({ pdfText: "Quarterly report" }, "text");
    expect(decoder.decode(canonical.bytes)).toBe("Quarterly report");
  });

  test("wraps a 79-character PDF title by its bold width", async () => {
    const title = "W".repeat(79);
    const output = await renderArtifactExport({ pdfText: title }, "pdf");
    const lines = await drawnPdfLines(output.bytes);
    expect(lines.length).toBeGreaterThan(0);
    await expectPdfLinesFit(lines);
    expect(lines).toHaveLength(3);
    expect(lines.every((line) => line.bold && line.size === 16)).toBe(true);
    expect(lines.map((line) => line.text).join("")).toBe(title);
    expectPdfLinesDoNotOverlap(lines);
  });

  test("wraps an 85-character all-caps PDF body line by its regular width", async () => {
    const body = "M".repeat(85);
    const output = await renderArtifactExport({ pdfText: `Title\n${body}` }, "pdf");
    const lines = await drawnPdfLines(output.bytes);
    expect(lines.length).toBeGreaterThan(0);
    await expectPdfLinesFit(lines);
    const bodyLines = lines.filter((line) => !line.bold);
    expect(bodyLines.length).toBeGreaterThan(1);
    expect(bodyLines.map((line) => line.text).join("")).toBe(body);
    expectPdfLinesDoNotOverlap(lines);
  });

  test("wraps kerned-looking PDF body text by its unkerned drawn width", async () => {
    const widthDoc = await PDFDocument.create();
    const regular = await widthDoc.embedFont(StandardFonts.Helvetica);
    expect(pdfUnkernedTextWidth(regular, "AV", 11)).toBeCloseTo((667 + 667) / 1000 * 11, 12);
    expect(regular.widthOfTextAtSize("AV", 11)).toBeLessThan(
      pdfUnkernedTextWidth(regular, "AV", 11),
    );
    const body = "AV".repeat(38);
    const output = await renderArtifactExport({ pdfText: `Title\n${body}` }, "pdf");
    const lines = await drawnPdfLines(output.bytes);
    await expectPdfLinesFit(lines);
    const bodyLines = lines.filter((line) => !line.bold);
    expect(bodyLines.length).toBeGreaterThan(1);
    expect(bodyLines.map((line) => line.text).join("")).toBe(body);
    expectPdfLinesDoNotOverlap(lines);
  });

  test("limits a long single-paragraph PDF title to its first line", async () => {
    const input = Array.from({ length: 120 }, (_, index) => `word${index}`).join(" ");
    const output = await renderArtifactExport({ pdfText: input }, "pdf");
    const lines = await drawnPdfLines(output.bytes);
    await expectPdfLinesFit(lines);
    expect(lines[0]).toMatchObject({ bold: true, size: 16 });
    expect(lines.slice(1).every((line) => !line.bold && line.size === 11)).toBe(true);
    expect(`${lines[0]!.text} ${lines.slice(1).map((line) => line.text).join(" ")}`).toBe(input);
    expectPdfLinesDoNotOverlap(lines);
  });

  test("keeps three title lines bold but limits a title that needs four", async () => {
    const threeLineTitle = "W".repeat(79);
    const threeLineOutput = await renderArtifactExport({ pdfText: threeLineTitle }, "pdf");
    const threeLines = await drawnPdfLines(threeLineOutput.bytes);
    expect(threeLines).toHaveLength(3);
    expect(threeLines.every((line) => line.bold && line.size === 16)).toBe(true);

    const fourLineTitle = "W".repeat(100);
    const fourLineOutput = await renderArtifactExport({ pdfText: fourLineTitle }, "pdf");
    const limitedLines = await drawnPdfLines(fourLineOutput.bytes);
    await expectPdfLinesFit(limitedLines);
    expect(limitedLines.filter((line) => line.bold)).toHaveLength(1);
    expect(limitedLines[0]).toMatchObject({ bold: true, size: 16 });
    expect(limitedLines.slice(1).every((line) => !line.bold && line.size === 11)).toBe(true);
    expect(limitedLines.map((line) => line.text).join("")).toBe(fourLineTitle);
    expectPdfLinesDoNotOverlap(limitedLines);
  });

  test("wraps a 79-character PDF title and an 85-character all-caps line at word boundaries", async () => {
    const title = "Quarterly revenue review for the northern region and its coastal sales offices.";
    const body = "QUARTERLY REVENUE REVIEW FOR THE NORTHERN REGION AND ALL OF ITS COASTAL SALES OFFICES";
    expect(title).toHaveLength(79);
    expect(body).toHaveLength(85);
    const output = await renderArtifactExport({ pdfText: `${title}\n${body}` }, "pdf");
    const lines = await drawnPdfLines(output.bytes);
    expect(lines.length).toBeGreaterThan(0);
    await expectPdfLinesFit(lines);
    const titleLines = lines.filter((line) => line.bold);
    const bodyLines = lines.filter((line) => !line.bold);
    expect(titleLines.length).toBeGreaterThan(1);
    expect(titleLines.every((line) => line.size === 16)).toBe(true);
    expect(titleLines.map((line) => line.text).join(" ")).toBe(title);
    expect(bodyLines.length).toBeGreaterThan(1);
    expect(bodyLines.map((line) => line.text).join(" ")).toBe(body);
    for (let index = 1; index < titleLines.length; index += 1) {
      expect(titleLines[index - 1]!.y - titleLines[index]!.y).toBe(20);
    }
    expect(titleLines.at(-1)!.y - bodyLines[0]!.y).toBe(24);
    expectPdfLinesDoNotOverlap(lines);
  });

  test("wraps a 106-character PDF URL without losing piece boundaries", async () => {
    const url = `https://example.com/${"a".repeat(86)}`;
    expect(url).toHaveLength(106);
    const output = await renderArtifactExport({ pdfText: `Title\n${url}` }, "pdf");
    const lines = await drawnPdfLines(output.bytes);
    expect(lines.length).toBeGreaterThan(0);
    await expectPdfLinesFit(lines);
    const urlLines = lines.filter((line) => !line.bold);
    expect(urlLines.length).toBeGreaterThan(1);
    expect(urlLines.map((line) => line.text).join("")).toBe(url);
    expectPdfLinesDoNotOverlap(lines);
  });

  test("keeps short PDF text on one line", async () => {
    const output = await renderArtifactExport({ pdfText: "Short title" }, "pdf");
    const lines = await drawnPdfLines(output.bytes);
    expect(lines.length).toBeGreaterThan(0);
    await expectPdfLinesFit(lines);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.text).toBe("Short title");
  });

  test("wraps PDF body text onto a second page without overlap", async () => {
    const body = Array.from({ length: 900 }, (_, index) => `word${index}`).join(" ");
    const input = `Title\n${body}`;
    const output = await renderArtifactExport({ pdfText: input }, "pdf");
    const pdf = await PDFDocument.load(output.bytes);
    const lines = await drawnPdfLines(output.bytes);
    expect(pdf.getPageCount()).toBeGreaterThanOrEqual(2);
    await expectPdfLinesFit(lines);
    expectPdfLinesDoNotOverlap(lines);
    expect(lines.find((line) => line.pageIndex === 1)?.y).toBe(738);
    expect(lines.map((line) => line.text).join(" ")).toBe(input.replace("\n", " "));
  });

  test("rejects unsupported PDF Unicode instead of replacing it", async () => {
    try {
      await renderArtifactExport({ pdfText: "Quarterly report 🚀 東京" }, "pdf");
      throw new Error("expected PDF export to reject unsupported Unicode");
    } catch (error) {
      expect(error).toBeInstanceOf(UnsupportedPdfUnicodeError);
      expect(error).toMatchObject({
        code: "PDF_UNSUPPORTED_UNICODE",
        unsupportedCharacters: ["🚀", "東", "京"],
      });
    }
  });

  test("reorders PDF pages as new bytes without touching the source", async () => {
    const fixture = await threePageFixture();
    expect(await pdfPageCount(fixture)).toBe(3);

    const reordered = await applyPdfPageOperation(fixture, { type: "reorder", order: [2, 0, 1] });
    // Page identity is carried by width (201/202/203); reordering rewrites order.
    expect(await pageWidths(reordered)).toEqual([203, 201, 202]);
    // Source bytes are untouched by the pure operation.
    expect(await pageWidths(fixture)).toEqual([201, 202, 203]);
    // Every page's drawn marker text survives the copy, none is lost.
    const streams = await decodedPdfStreams(reordered);
    for (const marker of ["<5031>", "<5032>", "<5033>"]) expect(streams).toContain(marker);
  });

  test("writes the same PDF bytes whatever the clock says", async () => {
    const fixture = await threePageFixture();
    const at = async (time: string) => {
      setSystemTime(new Date(time));
      try {
        return {
          edited: await applyPdfPageOperation(fixture, { type: "reorder", order: [2, 0, 1] }),
          exported: (await renderArtifactExport({ pdfText: "page one" }, "pdf")).bytes,
        };
      } finally {
        setSystemTime();
      }
    };
    expect(await at("2026-10-16T00:00:00Z")).toEqual(await at("2027-01-01T12:34:56Z"));
  });

  test("deletes PDF pages, keeping count and remaining order", async () => {
    const fixture = await threePageFixture();
    const deleted = await applyPdfPageOperation(fixture, { type: "delete", pages: [1] });
    expect(await pdfPageCount(deleted)).toBe(2);
    expect(await pageWidths(deleted)).toEqual([201, 203]);
    const streams = await decodedPdfStreams(deleted);
    expect(streams).toContain("<5031>"); // page 1 marker "P1"
    expect(streams).toContain("<5033>"); // page 3 marker "P3"
    expect(streams).not.toContain("<5032>"); // deleted page 2 marker "P2" is gone
  });

  test("rejects invalid PDF page operations instead of corrupting bytes", async () => {
    const fixture = await threePageFixture();
    await expect(applyPdfPageOperation(fixture, { type: "reorder", order: [0, 1] })).rejects
      .toBeInstanceOf(PdfPageOperationError);
    await expect(applyPdfPageOperation(fixture, { type: "reorder", order: [0, 1, 1] })).rejects
      .toThrow("duplicated");
    await expect(applyPdfPageOperation(fixture, { type: "delete", pages: [0, 1, 2] })).rejects
      .toThrow("cannot delete every page");
    await expect(applyPdfPageOperation(fixture, { type: "delete", pages: [9] })).rejects
      .toThrow("out of range");
    await expect(applyPdfPageOperation(new Uint8Array([1, 2, 3]), { type: "delete", pages: [0] }))
      .rejects.toBeInstanceOf(PdfPageOperationError);
  });

  for (const [format, extract] of [
    ["DOCX", extractDocxText],
    ["XLSX", extractXlsxWorkbook],
    ["PPTX", extractPptxSlides],
  ] as const) {
    test(`rejects excessive ${format} decompressed size before extraction`, async () => {
      await expect(extract(await zipWithDeclaredSize(50_000_001))).rejects.toThrow(
        "decompressed size limit",
      );
    });
  }

  test("rejects excessive Office import output", async () => {
    const output = await renderArtifactExport({ text: "a".repeat(1_000_000) }, "docx");
    await expect(extractDocxText(output.bytes)).rejects.toThrow("output size limit");
  });

  test("preserves rich document formatting and theme when exporting a themed document to DOCX", async () => {
    const html =
      '<h1>Quarterly Report</h1>' +
      '<p>Revenue was <strong>up 20%</strong> and <em>margins improved</em>. ' +
      'See <a href="https://loop.dev">Loop</a>.</p>' +
      "<ul><li>North region</li><li>South region</li></ul>" +
      "<ol><li>First step</li><li>Second step</li></ol>" +
      '<table><tbody><tr><th>Metric</th><th>Value</th></tr>' +
      '<tr><td colspan="2">Latency 42ms</td></tr></tbody></table>';
    // Distinct theme colors so the DOCX mapping is unambiguous in the assertions.
    const document_ = {
      document: {
        schemaVersion: 2 as const,
        theme: {
          background: { type: "color" as const, color: "#223344" },
          heading: "#ff0000",
          body: "#00ff00",
          accent: "#0000ff",
        },
        html,
      },
    };
    const output = await renderArtifactExport(document_, "docx");
    expect(output.contentType).toBe(DOCX_CONTENT_TYPE);

    const zip = await JSZip.loadAsync(output.bytes);
    const document = await zip.file("word/document.xml")?.async("string") ?? "";
    // Real DOCX structure, not flattened plain text.
    expect(document).toMatch(/Heading1/i); // <h1> maps to a Word heading style
    expect(document).toMatch(/<w:b\b/); // <strong> maps to a bold run
    expect(document).toMatch(/<w:i\b/); // <em> maps to an italic run
    expect(document).toMatch(/<w:tbl>/); // <table> maps to a Word table
    expect(document).toMatch(/<w:numPr>/); // <ol> maps to a numbered list
    expect(document).toMatch(/<w:gridSpan/); // colspan maps to a grid span
    // Theme maps honestly: a solid page background, heading + body run colors.
    expect(document).toMatch(/<w:background[^>]*w:color="223344"/); // page background
    expect(document).toMatch(/<w:color w:val="FF0000"/); // heading color
    expect(document).toMatch(/<w:color w:val="00FF00"/); // body color

    // Content still round-trips through extraction.
    const text = await extractDocxText(output.bytes);
    expect(text).toContain("Quarterly Report");
    expect(text).toContain("up 20%");
    expect(text).toContain("North region");
    expect(text).toContain("Latency 42ms");
  });

  test("round-trips a PPTX export back into an editable native deck", async () => {
    const deck = {
      schemaVersion: 2 as const,
      theme: {
        background: { type: "color" as const, color: "#101828" },
        heading: "#ffffff",
        body: "#c8c8e0",
        accent: "#5eb0ff",
      },
      slides: [
        {
          id: "s1",
          background: { type: "color" as const, color: "#0b1220" },
          blocks: [
            {
              id: "h",
              type: "heading" as const,
              x: 6,
              y: 8,
              w: 88,
              h: 17,
              content: "Quarterly Review",
              style: { fontSize: 96, bold: true, align: "left" as const, color: "#ffd166" },
            },
            {
              id: "b",
              type: "text" as const,
              x: 6,
              y: 30,
              w: 88,
              h: 50,
              content: "First point\nSecond point",
              style: { fontSize: 44, align: "center" as const, color: "#c8c8e0" },
            },
          ],
        },
      ],
    };
    const output = await renderArtifactExport({ deck }, "pptx");
    const imported = await extractPptxDeck(output.bytes);
    expect(imported).not.toBeNull();
    expect(imported!.images).toHaveLength(0);
    expect(imported!.deck.slides).toHaveLength(1);

    const slide = imported!.deck.slides[0]!;
    // Solid slide background is recovered.
    expect(slide.background).toEqual({ type: "color", color: "#0b1220" });

    const heading = slide.blocks.find((block) => block.type === "heading");
    const body = slide.blocks.find((block) => block.type === "text");
    expect(heading).toBeDefined();
    expect(body).toBeDefined();

    // Position round-trips exactly (EMU math mirrors the export).
    expect(Math.round(heading!.x)).toBe(6);
    expect(Math.round(heading!.y)).toBe(8);
    expect(Math.round(heading!.w)).toBe(88);
    expect(Math.round(heading!.h)).toBe(17);

    // Content, size, weight, color, and alignment are preserved.
    expect(heading!.content).toBe("Quarterly Review");
    expect(heading!.style?.fontSize).toBe(96);
    expect(heading!.style?.bold).toBe(true);
    expect(heading!.style?.color).toBe("#ffd166");
    expect(heading!.style?.align).toBe("left");

    expect(body!.content).toBe("First point\nSecond point");
    expect(body!.style?.fontSize).toBe(44);
    expect(body!.style?.align).toBe("center");
    expect(body!.style?.color).toBe("#c8c8e0");
  });

  test("scales imported PPTX fonts against a noncanonical slide height", async () => {
    const pptx = new PptxGenJS();
    pptx.defineLayout({ name: "WIDE_75", width: 13.333, height: 7.5 });
    pptx.layout = "WIDE_75";
    const slide = pptx.addSlide();
    slide.addText("First paragraph\nSecond paragraph", {
      x: 1,
      y: 1,
      w: 10,
      h: 2,
      fontSize: 20,
    });
    const written = await pptx.write({ outputType: "nodebuffer" });
    const bytes = written instanceof Uint8Array ? written : new Uint8Array(written as ArrayBuffer);

    const imported = await extractPptxDeck(bytes);
    const block = imported?.deck.slides[0]?.blocks[0];
    expect(block?.content).toBe("First paragraph\nSecond paragraph");
    expect(block?.style?.fontSize).toBe(40);
  });

  test("inherits placeholder geometry without importing layout or master prompt text", async () => {
    const imported = await extractPptxDeck(await placeholderDeckFixture());
    expect(imported).not.toBeNull();
    const blocks = imported!.deck.slides[0]!.blocks;
    const byContent = (content: string) => blocks.find((block) => block.content === content);

    const title = byContent("Inherited title");
    const body = byContent("Inherited body");
    const subtitle = byContent("Master subtitle");
    const fallback = byContent("Default body text");
    const plain = byContent("Plain shape");
    const partial = byContent("Partial placeholder");
    const centeredTitle = byContent("Centered title text");
    const placedPlaceholder = byContent("Placed placeholder text");

    expect(title?.type).toBe("heading");
    expect(title).toMatchObject({ x: 10, y: 10, w: 80, h: 20 });
    expect(body?.type).toBe("text");
    expect(body).toMatchObject({ x: 10, y: 30, w: 80, h: 55 });
    expect(subtitle).toMatchObject({ x: 15, y: 40, w: 70, h: 30 });
    expect(fallback).toMatchObject({ x: 15, y: 40, w: 70, h: 30 });
    expect(partial).toMatchObject({ x: 30, y: 20, w: 40, h: 10 });
    expect(plain).toMatchObject({ x: 5, y: 5, w: 20, h: 10 });
    expect(centeredTitle).toMatchObject({ type: "heading", x: 20, y: 30, w: 60, h: 40 });
    expect(placedPlaceholder).toMatchObject({ type: "text", x: 5, y: 5, w: 20, h: 10 });
    expect(blocks.map((block) => block.content)).toEqual([
      "Inherited title",
      "Inherited body",
      "Master subtitle",
      "Default body text",
      "Plain shape",
      "Partial placeholder",
      "Centered title text",
      "Placed placeholder text",
    ]);
    expect(blocks.some((block) => block.content.includes("Click to add"))).toBe(false);
  });

  test("matches layout and master placeholders by their rules and still skips date, footer and slide number placeholders", async () => {
    const imported = await extractPptxDeck(await placeholderRevisionDeckFixture());
    expect(imported).not.toBeNull();
    const blocks = imported!.deck.slides[0]!.blocks;
    const byContent = (content: string) => blocks.find((block) => block.content === content);

    expect(byContent("Offset only default")).toMatchObject({ x: 30, y: 20, w: 80, h: 55 });
    expect(byContent("Object master body")).toMatchObject({ x: 20, y: 20, w: 60, h: 30 });
    expect(byContent("Subtitle master body")).toMatchObject({ x: 20, y: 20, w: 60, h: 30 });
    expect(byContent("Subtitle avoids footer")).toMatchObject({ x: 20, y: 20, w: 60, h: 30 });
    expect(byContent("3")).toBeUndefined();
    expect(byContent("4")).toMatchObject({ x: 5, y: 5, w: 20, h: 10 });
    expect(byContent("Ambiguous object default")).toMatchObject({ x: 10, y: 30, w: 80, h: 55 });
  });

  test("reads a shared placeholder layout once per deck import", async () => {
    const zip = await JSZip.loadAsync(await placeholderRevisionDeckFixture());
    const slideXml = await zip.file("ppt/slides/slide1.xml")?.async("string");
    const slideRels = await zip.file("ppt/slides/_rels/slide1.xml.rels")?.async("string");
    expect(slideXml).toBeDefined();
    expect(slideRels).toBeDefined();
    zip.file("ppt/slides/slide2.xml", slideXml!);
    zip.file("ppt/slides/_rels/slide2.xml.rels", slideRels!);
    const bytes = await zip.generateAsync({ type: "uint8array" });
    let layoutReads = 0;
    let masterReads = 0;

    const imported = await withZipStringReadSpy(
      "ppt/slideLayouts/slideLayout1.xml",
      (readCount) => {
        layoutReads = readCount;
        if (readCount > 1) throw new Error("layout read more than once");
      },
      () => withZipStringReadSpy(
        "ppt/slideMasters/slideMaster1.xml",
        (readCount) => {
          masterReads = readCount;
          if (readCount > 1) throw new Error("master read more than once");
        },
        () => extractPptxDeck(bytes),
      ),
    );

    expect(imported?.deck.slides).toHaveLength(2);
    expect(layoutReads).toBe(1);
    expect(masterReads).toBe(1);
  });

  test("does not read placeholder parents for a slide without placeholders", async () => {
    const zip = await JSZip.loadAsync(await placeholderRevisionDeckFixture());
    const plainGeometry = '<a:xfrm><a:off x="457200" y="257175"/><a:ext cx="1828800" cy="514350"/></a:xfrm>';
    zip.file("ppt/slides/slide1.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
      <p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree>
        ${pptxTextShape({ id: 2, name: "Plain", text: "Plain slide text", xfrm: plainGeometry })}
      </p:spTree></p:cSld></p:sld>`);
    const bytes = await zip.generateAsync({ type: "uint8array" });
    let layoutReads = 0;

    const imported = await withZipStringReadSpy(
      "ppt/slideLayouts/slideLayout1.xml",
      (readCount) => {
        layoutReads = readCount;
        throw new Error("layout must not be read");
      },
      () => extractPptxDeck(bytes),
    );

    expect(imported?.deck.slides[0]?.blocks[0]?.content).toBe("Plain slide text");
    expect(layoutReads).toBe(0);
  });

  test("uses default geometry when a layout or master part cannot be read", async () => {
    const cases = [
      { path: "ppt/slideLayouts/slideLayout1.xml", content: "Inherited title", geometry: { x: 5, y: 5, w: 90, h: 20 } },
      { path: "ppt/slideMasters/slideMaster1.xml", content: "Master subtitle", geometry: { x: 10, y: 25, w: 80, h: 20 } },
    ] as const;

    for (const item of cases) {
      const imported = await withZipStringReadSpy(
        item.path,
        () => {
          throw new Error("corrupt parent part");
        },
        async () => extractPptxDeck(await placeholderDeckFixture()),
      );
      const block = imported?.deck.slides[0]?.blocks.find((candidate) => candidate.content === item.content);
      expect(block).toMatchObject(item.geometry);
    }
  });

  test("uses placeholder defaults when hierarchy relationships or parts are missing", async () => {
    const cases = [
      { relation: "ppt/slides/_rels/slide1.xml.rels", remove: true, content: "Inherited title", geometry: { x: 5, y: 5, w: 90, h: 20 } },
      { relation: "ppt/slides/_rels/slide1.xml.rels", missingTarget: "../slideLayouts/missing.xml", content: "Inherited title", geometry: { x: 5, y: 5, w: 90, h: 20 } },
      { relation: "ppt/slideLayouts/_rels/slideLayout1.xml.rels", remove: true, content: "Master subtitle", geometry: { x: 10, y: 25, w: 80, h: 20 } },
      { relation: "ppt/slideLayouts/_rels/slideLayout1.xml.rels", missingTarget: "../slideMasters/missing.xml", content: "Master subtitle", geometry: { x: 10, y: 25, w: 80, h: 20 } },
    ] as const;

    for (const item of cases) {
      const zip = await JSZip.loadAsync(await placeholderDeckFixture());
      const relationFile = zip.file(item.relation);
      expect(relationFile).not.toBeNull();
      if ("missingTarget" in item) {
        const relationshipXml = await relationFile!.async("string");
        expect(relationshipXml).toContain('Target="../');
        zip.file(item.relation, relationshipXml.replace(/Target="[^"]+"/, `Target="${item.missingTarget}"`));
      } else {
        zip.remove(item.relation);
      }
      const imported = await extractPptxDeck(await zip.generateAsync({ type: "uint8array" }));
      const block = imported?.deck.slides[0]?.blocks.find((candidate) => candidate.content === item.content);
      expect(block).toMatchObject(item.geometry);
    }
  });

  test("preserves literal XML entity text in a PPTX text box", async () => {
    const pptx = new PptxGenJS();
    const text = '&quot; &apos; &amp;lt; " \' < &';
    pptx.addSlide().addText(text, { x: 1, y: 1, w: 8, h: 2 });
    const written = await pptx.write({ outputType: "nodebuffer" });
    const imported = await extractPptxDeck(new Uint8Array(written as Buffer));

    expect(imported?.deck.slides[0]?.blocks[0]?.content).toBe(text);
  });

  describe("PPTX slide order", () => {
    async function letteredDeck(letters: string[], image?: string): Promise<JSZip> {
      const pptx = new PptxGenJS();
      for (const letter of letters) {
        const slide = pptx.addSlide();
        slide.addText(letter, { x: 1, y: 1, w: 2, h: 1 });
        if (image && letter === letters[0]) {
          slide.addImage({ data: `image/png;base64,${image}`, x: 4, y: 2, w: 2, h: 1 });
        }
      }
      return JSZip.loadAsync(await pptx.write({ outputType: "nodebuffer" }) as Buffer);
    }
    async function editManifest(zip: JSZip, edit: (ids: string[]) => string[]): Promise<Uint8Array> {
      const path = "ppt/presentation.xml";
      const manifest = await zip.file(path)?.async("string") ?? "";
      const ids = manifest.match(/<p:sldId\b[^>]*\/>/g) ?? [];
      expect(ids.length).toBeGreaterThan(1);
      zip.file(path, manifest.replace(ids.join(""), edit(ids).join("")));
      return zip.generateAsync({ type: "uint8array" });
    }
    async function importedOrder(bytes: Uint8Array): Promise<{ deck: unknown[]; slides: string[] }> {
      const imported = await extractPptxDeck(bytes);
      return {
        deck: imported?.deck.slides.map((slide) => slide.blocks[0]?.content) ?? [],
        slides: (await extractPptxSlides(bytes)).map((slide) => slide.title),
      };
    }

    test("follows the slide list in presentation.xml, not the part file names", async () => {
      const bytes = await editManifest(await letteredDeck(["A", "B"]), (ids) => ids.toReversed());
      expect(await importedOrder(bytes)).toEqual({ deck: ["B", "A"], slides: ["B", "A"] });
    });

    test("keeps a slide part the list leaves out, after the listed slides", async () => {
      const bytes = await editManifest(
        await letteredDeck(["A", "B", "C"]),
        (ids) => [ids[2]!, ids[1]!],
      );
      expect(await importedOrder(bytes)).toEqual({ deck: ["C", "B", "A"], slides: ["C", "B", "A"] });
    });

    test("imports a slide listed twice once", async () => {
      const bytes = await editManifest(
        await letteredDeck(["A", "B"]),
        (ids) => [ids[1]!, ids[0]!, ids[1]!],
      );
      expect(await importedOrder(bytes)).toEqual({ deck: ["B", "A"], slides: ["B", "A"] });
    });

    test("uses file number order when the list cannot be resolved", async () => {
      const withoutRels = await letteredDeck(["A", "B"]);
      withoutRels.remove("ppt/_rels/presentation.xml.rels");
      expect(await importedOrder(await editManifest(withoutRels, (ids) => ids.toReversed())))
        .toEqual({ deck: ["A", "B"], slides: ["A", "B"] });

      // rId1 is the slide master, rId99 does not exist: neither is a slide.
      const badIds = await editManifest(await letteredDeck(["A", "B"]), (ids) => [
        ids[1]!.replace(/r:id="[^"]+"/, 'r:id="rId1"'),
        ids[0]!.replace(/r:id="[^"]+"/, 'r:id="rId99"'),
      ]);
      expect(await importedOrder(badIds)).toEqual({ deck: ["A", "B"], slides: ["A", "B"] });
    });

    /** Swap the slide list, then rewrite the manifest and its relationships. */
    async function rewrittenDeck(
      rewrite: { manifest?: (xml: string) => string; rels?: (xml: string) => string },
    ): Promise<Uint8Array> {
      const zip = await JSZip.loadAsync(
        await editManifest(await letteredDeck(["A", "B"]), (ids) => ids.toReversed()),
      );
      for (const [path, edit] of [
        ["ppt/presentation.xml", rewrite.manifest],
        ["ppt/_rels/presentation.xml.rels", rewrite.rels],
      ] as const) {
        if (!edit) continue;
        const before = await zip.file(path)?.async("string") ?? "";
        const after = edit(before);
        expect(after).not.toBe(before);
        zip.file(path, after);
      }
      return zip.generateAsync({ type: "uint8array" });
    }
    const strictNamespaces = (xml: string) =>
      xml.replaceAll("http://schemas.openxmlformats.org/presentationml/2006/main", "http://purl.oclc.org/ooxml/presentationml/main")
        .replaceAll(
          "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
          "http://purl.oclc.org/ooxml/officeDocument/relationships",
        );
    /** Edit the relationship of slide B (slide2.xml) only. */
    const slideTwoRel = (edit: (rel: string) => string) => (xml: string) =>
      xml.replace(/<Relationship\b[^>]*slides\/slide2\.xml[^>]*>/, edit);

    test.each([
      ["another presentation prefix", {
        manifest: (xml: string) => xml.replaceAll("<p:", "<deck:").replaceAll("</p:", "</deck:")
          .replace("xmlns:p=", "xmlns:deck="),
      }],
      ["another relationship prefix", {
        manifest: (xml: string) => xml.replaceAll(" r:id=", " rel:id=").replace("xmlns:r=", "xmlns:rel="),
      }],
      ["single quotes and spaces around the id", {
        manifest: (xml: string) => xml.replace(/ r:id="([^"]+)"/g, " r:id = '$1'"),
      }],
      ["a prefixed relationships part", {
        rels: (xml: string) => xml.replaceAll("<Relationship", "<x:Relationship")
          .replaceAll("</Relationship", "</x:Relationship").replace("xmlns=", "xmlns:x="),
      }],
      ["a commented-out slide id", {
        manifest: (xml: string) => {
          const last = /<p:sldId\b[^>]*\/><\/p:sldIdLst>/.exec(xml)?.[0].replace("</p:sldIdLst>", "");
          return xml.replace("<p:sldIdLst>", `<p:sldIdLst><!-- ${last} -->`);
        },
      }],
      ["an absolute target", {
        rels: slideTwoRel((rel) => rel.replace("slides/slide2.xml", "/ppt/slides/slide2.xml")),
      }],
      ["a target in another letter case", {
        rels: slideTwoRel((rel) => rel.replace("slides/slide2.xml", "slides/Slide2.xml")),
      }],
      ["the Strict namespaces", {
        manifest: (xml: string) => strictNamespaces(xml),
        rels: (xml: string) => strictNamespaces(xml),
      }],
    ])("reads the slide list with %s", async (_name, rewrite) => {
      expect(await importedOrder(await rewrittenDeck(rewrite)))
        .toEqual({ deck: ["B", "A"], slides: ["B", "A"] });
    });

    test.each([
      ["a relationship that is not a slide", {
        rels: slideTwoRel((rel) => rel.replace('/slide"', '/customXml"')),
      }],
      ["a slide relationship type from another vocabulary", {
        rels: slideTwoRel((rel) => rel.replace(/Type="[^"]+"/, 'Type="https://example.invalid/slide"')),
      }],
      ["an unknown target mode", {
        rels: slideTwoRel((rel) => rel.replace("<Relationship ", '<Relationship TargetMode="Bogus" ')),
      }],
      ["a list in another namespace", {
        manifest: (xml: string) =>
          xml.replace(/<p:sldIdLst>.*<\/p:sldIdLst>/s, (list) =>
            list.replaceAll("p:sldId", "x:sldId").replace("<x:sldIdLst", '<x:sldIdLst xmlns:x="urn:other"')),
      }],
      ["relationships under a root in another namespace", {
        rels: (xml: string) =>
          xml.replace("<Relationships ", '<x:Relationships xmlns:x="urn:other" ')
            .replace("</Relationships>", "</x:Relationships>"),
      }],
      ["an external relationship", {
        rels: slideTwoRel((rel) => rel.replace("<Relationship ", '<Relationship TargetMode="External" ')),
      }],
      ["an empty list", {
        manifest: (xml: string) => xml.replace(/<p:sldIdLst>.*<\/p:sldIdLst>/s, "<p:sldIdLst></p:sldIdLst>"),
      }],
      ["a self-closing list", {
        manifest: (xml: string) => xml.replace(/<p:sldIdLst>.*<\/p:sldIdLst>/s, "<p:sldIdLst/>"),
      }],
      ["a list that belongs to an extension", {
        manifest: (xml: string) => xml.replace(/<p:sldIdLst>.*<\/p:sldIdLst>/s, (list) => `<p:extLst>${list}</p:extLst>`),
      }],
      ["a manifest that is not well formed", {
        manifest: (xml: string) => xml.replace("</p:presentation>", ""),
      }],
    ])("does not reorder slides from %s", async (_name, rewrite) => {
      expect(await importedOrder(await rewrittenDeck(rewrite)))
        .toEqual({ deck: ["A", "B"], slides: ["A", "B"] });
    });

    test("stops reading a manifest with extreme nesting", async () => {
      const levels = 40_000;
      const bytes = await rewrittenDeck({
        manifest: (xml) =>
          xml.replace("</p:presentation>", `${"<p:x>".repeat(levels)}${"</p:x>".repeat(levels)}</p:presentation>`),
      });
      expect(await importedOrder(bytes)).toEqual({ deck: ["A", "B"], slides: ["A", "B"] });
    });

    test("keeps the file number order when the list's parts are longer than any deck's", async () => {
      const bytes = await rewrittenDeck({
        manifest: (xml) => xml.replace("<p:sldIdLst>", `<!--${" ".repeat(1_000_000)}--><p:sldIdLst>`),
      });
      expect(await importedOrder(bytes)).toEqual({ deck: ["A", "B"], slides: ["A", "B"] });
    });

    test("resolves an id once, however often the list names it", async () => {
      const slideType = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide";
      const bytes = await rewrittenDeck({
        manifest: (xml) => xml.replace("<p:sldIdLst>", `<p:sldIdLst>${'<p:sldId id="900" r:id="rId900"/>'.repeat(12_000)}`),
        rels: (xml) =>
          xml.replace("</Relationships>", `<Relationship Id="rId900" Type="${slideType}" Target="slides/${"A".repeat(500_000)}.xml"/></Relationships>`),
      });
      expect(await importedOrder(bytes)).toEqual({ deck: ["B", "A"], slides: ["B", "A"] });
    });

    test("finds a slide part named in another letter case", async () => {
      const zip = await JSZip.loadAsync(await rewrittenDeck({
        rels: slideTwoRel((rel) => rel.replace("slides/slide2.xml", "slides/Slide2.xml")),
      }));
      const slide = await zip.file("ppt/slides/slide2.xml")?.async("string");
      expect(slide).toBeDefined();
      zip.remove("ppt/slides/slide2.xml");
      zip.file("ppt/slides/Slide2.xml", slide!);
      expect(await importedOrder(await zip.generateAsync({ type: "uint8array" })))
        .toEqual({ deck: ["B", "A"], slides: ["B", "A"] });
    });

    test("reads slide text when the manifest entry cannot be decompressed", async () => {
      const zip = await letteredDeck(["A", "B"]);
      const bytes = await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
      // The first match is the entry's local header; its data follows the name.
      const name = "ppt/presentation.xml";
      const data = Buffer.from(bytes).indexOf(name) + name.length;
      bytes.fill(0xff, data, data + 20);
      const reread = await JSZip.loadAsync(bytes);
      await expect(reread.file(name)!.async("string")).rejects.toThrow();
      expect((await extractPptxSlides(bytes)).map((slide) => slide.title)).toEqual(["A", "B"]);
      await expect(extractPptxDeck(bytes)).rejects.toThrow();
    });

    test("skips the entries it cannot resolve and keeps the order of the rest", async () => {
      const bytes = await editManifest(await letteredDeck(["A", "B", "C"]), (ids) => [
        ids[2]!,
        ids[0]!.replace(/r:id="[^"]+"/, 'r:id="rId99"'),
        ids[0]!.replace(/r:id="[^"]+"/, 'r:id="rId1"'),
        ids[1]!,
        ids[0]!,
      ]);
      expect(await importedOrder(bytes)).toEqual({ deck: ["C", "B", "A"], slides: ["C", "B", "A"] });
    });

    test("an image stays on its slide when the slide moves", async () => {
      const png =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
      const bytes = await editManifest(await letteredDeck(["A", "B"], png), (ids) => ids.toReversed());
      const imported = await extractPptxDeck(bytes);
      expect(imported?.deck.slides.map((slide) => slide.blocks[0]?.content)).toEqual(["B", "A"]);
      expect(imported?.images.map((image) => image.slideIndex)).toEqual([1]);
    });
  });

  test("falls back to canonical font scaling for invalid PPTX slide heights", async () => {
    const pptx = new PptxGenJS();
    pptx.defineLayout({ name: "DECK", width: 10, height: 5.625 });
    pptx.layout = "DECK";
    pptx.addSlide().addText("Readable text", { x: 1, y: 1, w: 8, h: 2, fontSize: 20 });
    const written = await pptx.write({ outputType: "nodebuffer" });

    for (const height of ["0", "1", "9".repeat(400), "9007199254740991"]) {
      const zip = await JSZip.loadAsync(written);
      const path = "ppt/presentation.xml";
      const presentation = await zip.file(path)?.async("string") ?? "";
      zip.file(path, presentation.replace(/\bcy="\d+"/, `cy="${height}"`));
      const imported = await extractPptxDeck(await zip.generateAsync({ type: "uint8array" }));
      const fontSize = imported?.deck.slides[0]?.blocks[0]?.style?.fontSize;
      expect(fontSize).toBe(53);
      expect(Number.isFinite(fontSize ?? Number.NaN)).toBe(true);
    }
  });

  test("a bad slide width sends both edges back to the canonical size", async () => {
    const pptx = new PptxGenJS();
    pptx.defineLayout({ name: "WIDE_75", width: 13.333, height: 7.5 });
    pptx.layout = "WIDE_75";
    pptx.addSlide().addText("Placed text", { x: 1, y: 1, w: 8, h: 2, fontSize: 20 });
    const written = await pptx.write({ outputType: "nodebuffer" });
    const zip = await JSZip.loadAsync(written);
    const path = "ppt/presentation.xml";
    const presentation = await zip.file(path)?.async("string") ?? "";
    zip.file(path, presentation.replace(/\bcx="\d+"/, 'cx="0"'));
    const imported = await extractPptxDeck(await zip.generateAsync({ type: "uint8array" }));
    const block = imported?.deck.slides[0]?.blocks[0];
    // Canonical 10 by 5.625 inch fallback for both edges: the font scale and the
    // vertical placement follow the same size the horizontal placement uses.
    expect(block?.style?.fontSize).toBe(53);
    expect(block?.y).toBeCloseTo((1 / 5.625) * 100, 1);
    expect(block?.x).toBeCloseTo(10, 1);
  });

  test("skips import when a PPTX has no parsable text (behaves as download-only)", async () => {
    // A deck with only a shape block yields no text boxes -> null (no native import).
    const deck = {
      schemaVersion: 2 as const,
      theme: {
        background: { type: "color" as const, color: "#101828" },
        heading: "#ffffff",
        body: "#c8c8e0",
        accent: "#5eb0ff",
      },
      slides: [
        {
          id: "s1",
          blocks: [
            {
              id: "shape",
              type: "shape" as const,
              x: 10,
              y: 10,
              w: 30,
              h: 20,
              content: "",
              style: { fill: "#5eb0ff" },
            },
          ],
        },
      ],
    };
    const output = await renderArtifactExport({ deck }, "pptx");
    expect(await extractPptxDeck(output.bytes)).toBeNull();
  });

  test("extracts embedded PPTX images: full-slide -> background, smaller -> block", async () => {
    // 1x1 PNGs embedded via pptxgenjs land in ppt/media referenced by slide <p:pic>;
    // the parser recovers bytes + geometry and marks a full-slide picture as the
    // slide background (generated-art case) and a smaller one as a positioned block.
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
    const pptx = new PptxGenJS();
    pptx.defineLayout({ name: "DECK", width: 10, height: 5.625 });
    pptx.layout = "DECK";
    const slide = pptx.addSlide();
    slide.addText("Cover", { x: 0.5, y: 0.4, w: 8, h: 1, fontSize: 40 });
    slide.addImage({ data: `image/png;base64,${png}`, x: 0, y: 0, w: 10, h: 5.625 }); // full-slide
    slide.addImage({ data: `image/png;base64,${png}`, x: 1, y: 2, w: 3, h: 2 }); // positioned
    const written = await pptx.write({ outputType: "nodebuffer" });
    const bytes = written instanceof Uint8Array ? written : new Uint8Array(written as ArrayBuffer);

    const imported = await extractPptxDeck(bytes);
    expect(imported).not.toBeNull();
    expect(imported!.images).toHaveLength(2);
    const background = imported!.images.find((image) => image.role === "background");
    const block = imported!.images.find((image) => image.role === "block");
    expect(background).toBeDefined();
    expect(block).toBeDefined();
    expect(background!.contentType).toBe("image/png");
    expect(background!.bytes.byteLength).toBeGreaterThan(0);
    expect(block!.slideIndex).toBe(0);
    expect(Math.round(block!.x)).toBe(10); // 1in / 10in
    expect(Math.round(block!.w)).toBe(30); // 3in / 10in
  });

  test("bundles multiple artifacts into one ZIP, disambiguating name collisions", async () => {
    const bundle = await buildArtifactBundle([
      { name: "report.txt", bytes: new TextEncoder().encode("alpha") },
      { name: "nested/dir/report.txt", bytes: new TextEncoder().encode("beta") },
      { name: "deck.pptx", bytes: new TextEncoder().encode("gamma") },
    ]);
    expect(bundle.contentType).toBe(ARTIFACT_BUNDLE_CONTENT_TYPE);
    expect(bundle.extension).toBe("zip");

    const zip = await JSZip.loadAsync(bundle.bytes);
    const names = Object.keys(zip.files).toSorted();
    expect(names).toEqual(["deck.pptx", "report (2).txt", "report.txt"]);
    // Path separators are stripped so entries stay flat and predictable.
    expect(names.some((name) => name.includes("/"))).toBe(false);
    expect(await zip.file("report.txt")?.async("string")).toBe("alpha");
    expect(await zip.file("report (2).txt")?.async("string")).toBe("beta");
  });

  // Each entry's bytes are its input position, so a dropped or overwritten file
  // shows as a missing index, not only a short list.
  async function bundledContents(names: readonly string[]): Promise<Record<string, string>> {
    const bundle = await buildArtifactBundle(
      names.map((name, index) => ({ name, bytes: new TextEncoder().encode(String(index)) })),
    );
    const zip = await JSZip.loadAsync(bundle.bytes);
    const contents: Record<string, string> = {};
    for (const name of Object.keys(zip.files)) {
      contents[name] = (await zip.file(name)?.async("string")) ?? "";
    }
    return contents;
  }

  test("keeps a real file's name when a copy would otherwise generate it", async () => {
    expect(await bundledContents(["a.txt", "a.txt", "a (2).txt"])).toEqual({
      "a.txt": "0",
      "a (3).txt": "1",
      "a (2).txt": "2",
    });
  });

  test("numbers repeats of a suffixed name and of a plain name without clashing", async () => {
    expect(await bundledContents(["a.txt", "a.txt", "a (2).txt", "a (2).txt"])).toEqual({
      "a.txt": "0",
      "a (3).txt": "1",
      "a (2).txt": "2",
      "a (2) (2).txt": "3",
    });
  });

  test("skips a suffix a real file already took, whatever the order", async () => {
    expect(await bundledContents(["a (2).txt", "a.txt", "a.txt"])).toEqual({
      "a (2).txt": "0",
      "a.txt": "1",
      "a (3).txt": "2",
    });
  });

  test("treats names differing only by case as one file, keeping each spelling", async () => {
    expect(await bundledContents(["Report.pdf", "report.pdf", "REPORT (2).pdf"])).toEqual({
      "Report.pdf": "0",
      "report (3).pdf": "1",
      "REPORT (2).pdf": "2",
    });
  });

  test("treats composed and decomposed letters as one file", async () => {
    const composed = "café.txt";
    const decomposed = "café.txt";
    expect(await bundledContents([composed, decomposed])).toEqual({
      [composed]: "0",
      "café (2).txt": "1",
    });
  });

  test("treats a trailing dot as the same Windows file name", async () => {
    expect(await bundledContents(["report", "report."])).toEqual({
      report: "0",
      "report (2).": "1",
    });
  });

  test("treats Windows-invalid characters as the same file name", async () => {
    expect(await bundledContents(["a:b.txt", "a?b.txt"])).toEqual({
      "a:b.txt": "0",
      "a?b (2).txt": "1",
    });
  });

  test("treats every Windows-invalid character like a real underscore", async () => {
    for (const character of '<>:"|?*') {
      expect(await bundledContents(["a_b.txt", `a${character}b.txt`])).toEqual({
        "a_b.txt": "0",
        [`a${character}b (2).txt`]: "1",
      });
    }
  });

  test("treats a trailing space after shortening as the same Windows file name", async () => {
    const stem = "a".repeat(254);
    expect(await bundledContents([stem, `${stem} b`])).toEqual({
      [stem]: "0",
      [`${"a".repeat(251)} (2)`]: "1",
    });
  });

  test("suffixes names with no extension and dotfiles at the end", async () => {
    expect(await bundledContents(["notes", "notes", ".env", ".env"])).toEqual({
      notes: "0",
      "notes (2)": "1",
      ".env": "2",
      ".env (2)": "3",
    });
  });

  test("suffixes before the last extension of a double extension", async () => {
    expect(await bundledContents(["a.tar.gz", "a.tar.gz"])).toEqual({
      "a.tar.gz": "0",
      "a.tar (2).gz": "1",
    });
  });

  test("keeps all 100 entries of a full archive sharing one name", async () => {
    const names = Array.from({ length: 100 }, (_, index) => (index % 2 ? "A.TXT" : "a.txt"));
    const contents = await bundledContents(names);
    expect(Object.values(contents).toSorted()).toEqual(names.map((_, index) => String(index)).toSorted());
  });

  const utf8Length = (name: string) => new TextEncoder().encode(name).byteLength;

  test("shortens a name past 255 bytes, keeping whole characters and the extension", async () => {
    // 176 three-byte characters plus `.txt` is 532 bytes, within the 180
    // character artifact name cap but too long for most file systems.
    const name = `${"文".repeat(176)}.txt`;
    const [entry, ...rest] = Object.keys(await bundledContents([name]));
    expect(rest).toEqual([]);
    expect(utf8Length(entry!)).toBeLessThanOrEqual(255);
    expect(entry).toBe(`${"文".repeat(83)}.txt`);
  });

  test("never cuts a four-byte character in half", async () => {
    const [entry] = Object.keys(await bundledContents([`${"a".repeat(250)}😀😀.md`]));
    expect(entry).toBe(`${"a".repeat(250)}.md`);
  });

  test("keeps names that shorten to the same text apart, with the suffix inside the limit", async () => {
    const stem = "名".repeat(170);
    const contents = await bundledContents([`${stem}一.pdf`, `${stem}二.pdf`, `${stem}三.pdf`]);
    expect(contents).toEqual({
      [`${"名".repeat(83)}.pdf`]: "0",
      [`${"名".repeat(82)} (2).pdf`]: "1",
      [`${"名".repeat(82)} (3).pdf`]: "2",
    });
    for (const entry of Object.keys(contents)) expect(utf8Length(entry)).toBeLessThanOrEqual(255);
  });

  test("shortens a name whose extension is too long to keep as a whole", async () => {
    const contents = await bundledContents([`a.${"é".repeat(150)}`, `a.${"é".repeat(150)}`]);
    const entries = Object.keys(contents);
    expect(Object.values(contents).toSorted()).toEqual(["0", "1"]);
    expect(entries[0]).toBe(`a.${"é".repeat(126)}`);
    expect(entries[1]).toBe(`a.${"é".repeat(124)} (2)`);
    for (const entry of entries) expect(utf8Length(entry)).toBeLessThanOrEqual(255);
  });

  test("keeps a name of exactly 255 bytes as it is", async () => {
    const name = `${"b".repeat(251)}.txt`;
    expect(await bundledContents([name])).toEqual({ [name]: "0" });
  });

  test("keeps every entry when names sanitize to the same fallback", async () => {
    expect(await bundledContents(["..", "/", "artifact", "artifact (2)"])).toEqual({
      artifact: "0",
      "artifact (3)": "1",
      "artifact (4)": "2",
      "artifact (2)": "3",
    });
  });
});

const decoder = new TextDecoder();

// Three pages whose per-page identity is encoded in a distinct width (201/202/
// 203) plus a drawn text marker ("P1"/"P2"/"P3", hex-encoded as <5031>..<5033>).
async function threePageFixture(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  ["P1", "P2", "P3"].forEach((marker, index) => {
    const page = doc.addPage([201 + index, 300]);
    page.drawText(marker, { x: 20, y: 150, size: 24, font });
  });
  return doc.save();
}

async function pageWidths(bytes: Uint8Array): Promise<number[]> {
  const doc = await PDFDocument.load(bytes);
  return doc.getPages().map((page) => Math.round(page.getWidth()));
}

async function decodedPdfStreams(bytes: Uint8Array): Promise<string> {
  const pdf = await PDFDocument.load(bytes);
  return pdf.context.enumerateIndirectObjects()
    .flatMap(([, object]) =>
      object instanceof PDFRawStream
        ? [decoder.decode(decodePDFRawStream(object).decode())]
        : []
    )
    .join("\n");
}

type DrawnPdfLine = Readonly<{
  text: string;
  bold: boolean;
  size: number;
  x: number;
  y: number;
  pageIndex: number;
}>;

async function drawnPdfLines(bytes: Uint8Array): Promise<DrawnPdfLine[]> {
  const pdf = await PDFDocument.load(bytes);
  const pattern = /\/(Helvetica(?:-Bold)?)-\d+ ([\d.]+) Tf[\s\S]*?1 0 0 1 ([\d.]+) ([\d.]+) Tm\s*<([0-9A-F]+)> Tj/g;
  return pdf.getPages().flatMap((page, pageIndex) => {
    const contents = page.node.Contents();
    const streams = contents instanceof PDFArray
      ? Array.from({ length: contents.size() }, (_, index) => contents.lookup(index, PDFRawStream))
      : contents instanceof PDFRawStream ? [contents] : [];
    const decoded = streams
      .map((stream) => decoder.decode(decodePDFRawStream(stream).decode()))
      .join("\n");
    return [...decoded.matchAll(pattern)].map((match) => ({
      text: (match[5]?.match(/.{2}/g) ?? [])
        .map((hex) => String.fromCharCode(Number.parseInt(hex, 16)))
        .join(""),
      bold: match[1] === "Helvetica-Bold",
      size: Number(match[2]),
      x: Number(match[3]),
      y: Number(match[4]),
      pageIndex,
    }));
  });
}

async function expectPdfLinesFit(lines: readonly DrawnPdfLine[]): Promise<void> {
  const doc = await PDFDocument.create();
  const regular = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  for (const line of lines) {
    expect(line.x).toBe(54);
    const font = line.bold ? bold : regular;
    const width = pdfUnkernedTextWidth(font, line.text, line.size);
    expect(width).toBeLessThanOrEqual(504);
  }
}

function pdfUnkernedTextWidth(font: PDFFont, text: string, size: number): number {
  return [...text].reduce(
    (total, character) => total + font.widthOfTextAtSize(character, size),
    0,
  );
}

function expectPdfLinesDoNotOverlap(lines: readonly DrawnPdfLine[]): void {
  for (let index = 1; index < lines.length; index += 1) {
    const previous = lines[index - 1];
    const current = lines[index];
    expect(previous).toBeDefined();
    expect(current).toBeDefined();
    if (previous!.pageIndex !== current!.pageIndex) continue;
    expect(previous!.y - current!.y).toBeGreaterThanOrEqual(Math.max(previous!.size, current!.size));
  }
}

async function zipWithDeclaredSize(size: number): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file("payload", "x");
  const bytes = await zip.generateAsync({ type: "uint8array" });
  const centralDirectory = bytes.findIndex((value, index) =>
    value === 0x50 && bytes[index + 1] === 0x4b && bytes[index + 2] === 0x01 &&
    bytes[index + 3] === 0x02
  );
  expect(centralDirectory).toBeGreaterThanOrEqual(0);
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setUint32(
    centralDirectory + 24,
    size,
    true,
  );
  return bytes;
}
