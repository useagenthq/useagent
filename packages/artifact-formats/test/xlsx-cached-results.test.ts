import { describe, expect, test } from "bun:test";
import ExcelJS from "exceljs";
import { workbookToCsv } from "@useagent/artifact-workspace";
import { extractXlsxWorkbook } from "../src/index";

/** Import a one-column sheet written by exceljs with these cells in column A. */
async function importColumn(
  cells: readonly { readonly value: ExcelJS.CellValue; readonly numFmt?: string }[],
) {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("Sheet1");
  cells.forEach(({ value, numFmt }, index) => {
    const cell = sheet.getCell(`A${index + 1}`);
    cell.value = value;
    if (numFmt) cell.numFmt = numFmt;
  });
  const book = await extractXlsxWorkbook(new Uint8Array(await workbook.xlsx.writeBuffer()));
  if (!book) throw new Error("the workbook was not imported");
  return book;
}

const DAY = new Date(Date.UTC(2026, 11, 25));

describe("XLSX import: cached formula results", () => {
  test("a cached error keeps its Excel error text", async () => {
    const book = await importColumn([
      { value: "Result" },
      { value: { formula: "1/0", result: { error: "#DIV/0!" } } },
      { value: { formula: "NA()", result: { error: "#N/A" } } },
    ]);
    expect(book.sheets[0]!.cells.A2).toEqual({ v: "#DIV/0!", f: "=1/0" });
    expect(book.sheets[0]!.cells.A3).toEqual({ v: "#N/A", f: "=NA()" });
    expect(workbookToCsv(book)).toBe("Result\n#DIV/0!\n#N/A");
  });

  test("a formula result is stored like the same value typed into a cell", async () => {
    const book = await importColumn([
      { value: DAY, numFmt: "yyyy-mm-dd" },
      { value: { formula: "A1", result: DAY }, numFmt: "yyyy-mm-dd" },
      { value: true },
      { value: { formula: "1=1", result: true } },
      { value: { formula: "1=2", result: false } },
      { value: { formula: "1+1", result: 2 } },
      { value: { formula: "UPPER(\"ok\")", result: "OK" } },
      { value: { formula: "1-1", result: 0 } },
      { value: { formula: "2+2" } },
    ]);
    const cells = book.sheets[0]!.cells;
    expect(cells.A1!.v).toBe("2026-12-25T00:00:00.000Z");
    expect(cells.A2!.v).toBe("2026-12-25T00:00:00.000Z");
    expect(cells.A3!.v).toBe("TRUE");
    expect(cells.A4!.v).toBe("TRUE");
    expect(cells.A5!.v).toBe("FALSE");
    expect(cells.A6!.v).toBe(2);
    expect(cells.A7!.v).toBe("OK");
    expect(cells.A8).toMatchObject({ v: 0, f: "=1-1" });
    // Saved without a result, as writers that do not calculate do.
    expect(cells.A9).toMatchObject({ v: "", f: "=2+2" });
  });

  test("a result that exceljs reads as an invalid date is stored blank", async () => {
    const book = await importColumn([
      { value: "Due" },
      { value: { formula: "NA()", result: { error: "#N/A" } }, numFmt: "yyyy-mm-dd" },
      { value: { formula: "\"soon\"", result: "soon" }, numFmt: "yyyy-mm-dd" },
      { value: { formula: "10^20", result: 1e20 }, numFmt: "yyyy-mm-dd" },
    ]);
    expect(book.sheets[0]!.cells.A2).toMatchObject({ v: "", f: "=NA()" });
    expect(book.sheets[0]!.cells.A3).toMatchObject({ v: "", f: "=\"soon\"" });
    expect(book.sheets[0]!.cells.A4).toMatchObject({ v: "", f: "=10^20" });
  });

  test("a boolean or numeric text result in a date-formatted cell follows exceljs's date", async () => {
    const book = await importColumn([
      { value: { formula: "1=1", result: true }, numFmt: "yyyy-mm-dd" },
      { value: { formula: "\"123\"", result: "123" }, numFmt: "yyyy-mm-dd" },
    ]);
    expect(book.sheets[0]!.cells.A1).toMatchObject({ v: "1899-12-31T00:00:00.000Z", f: "=1=1" });
    expect(book.sheets[0]!.cells.A2).toMatchObject({ v: "1900-05-02T00:00:00.000Z", f: "=\"123\"" });
  });
});
