import { describe, expect, test } from "bun:test";
import JSZip from "jszip";
import { csvToWorkbook } from "@useagent/artifact-workspace";
import { renderArtifactExport } from "../src";

function cellXml(sheetXml: string, ref: string): string {
  return new RegExp(`<c\\s+[^>]*r="${ref}"[^>]*>[\\s\\S]*?<\\/c>`).exec(sheetXml)?.[0] ?? "";
}

describe("CSV number XLSX export", () => {
  test("writes parsed numbers as numeric cells and preserves leading-zero text", async () => {
    const workbook = csvToWorkbook("10,9\n00123");
    const output = await renderArtifactExport({ workbook }, "xlsx");
    const zip = await JSZip.loadAsync(output.bytes);
    const sheetXml = await zip.file("xl/worksheets/sheet1.xml")!.async("string");
    const sharedStrings = await zip.file("xl/sharedStrings.xml")!.async("string");

    const a1 = cellXml(sheetXml, "A1");
    const b1 = cellXml(sheetXml, "B1");
    const a2 = cellXml(sheetXml, "A2");
    expect(a1).toContain("<v>10</v>");
    expect(a1).not.toMatch(/\st=(?:"s"|"inlineStr")/);
    expect(b1).toContain("<v>9</v>");
    expect(b1).not.toMatch(/\st=(?:"s"|"inlineStr")/);
    expect(a2).toMatch(/\st=(?:"s"|"inlineStr")/);
    expect(sharedStrings).toContain("00123");
  });
});
