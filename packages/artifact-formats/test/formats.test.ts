import { describe, expect, test } from "bun:test";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import PptxGenJS from "pptxgenjs";
import { decodePDFRawStream, PDFDocument, PDFRawStream, StandardFonts } from "pdf-lib";
import {
  DECK_THEME_PRESETS,
  migrateSlidesToDeck,
  type DeckBlock,
  type PresentationDeck,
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

describe("artifact native formats", () => {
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

  test("renders supported PDF text into the PDF content stream", async () => {
    const output = await renderArtifactExport({ pdfText: "Quarterly report" }, "pdf");
    expect(output.contentType).toBe(PDF_CONTENT_TYPE);
    expect(await decodedPdfStreams(output.bytes)).toContain(
      "<517561727465726C79207265706F7274> Tj",
    );

    const canonical = await renderArtifactExport({ pdfText: "Quarterly report" }, "text");
    expect(decoder.decode(canonical.bytes)).toBe("Quarterly report");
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
