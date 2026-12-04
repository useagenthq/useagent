import { describe, expect, test } from "bun:test";
import {
  csvToWorkbook,
  deckToSlides,
  migrateHtmlToDocument,
  migrateSlidesToDeck,
} from "@useagent/artifact-workspace";
import {
  ArtifactAuthoringError,
  exportWorkpieceState,
} from "./authoring";
import {
  buildInitialWorkpieceState,
  inferWorkpieceKind,
  MAX_RICH_WORKPIECE_SOURCE_BYTES,
  parseWorkpieceState,
} from "./workpiece";

describe("artifact workpiece registry", () => {
  test("recognizes bounded Office companions without enabling arbitrary binaries", () => {
    expect(inferWorkpieceKind(
      "brief.docx",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      MAX_RICH_WORKPIECE_SOURCE_BYTES,
    )).toBe("document");
    expect(inferWorkpieceKind(
      "model.xlsx",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      MAX_RICH_WORKPIECE_SOURCE_BYTES,
    )).toBe("spreadsheet");
    expect(inferWorkpieceKind("archive.zip", "application/zip", 42)).toBeNull();
  });

  test("keeps over-limit Office binaries download-only", () => {
    expect(inferWorkpieceKind(
      "huge.xlsx",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      MAX_RICH_WORKPIECE_SOURCE_BYTES + 1,
    )).toBeNull();
    expect(inferWorkpieceKind(
      "huge.bin",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      MAX_RICH_WORKPIECE_SOURCE_BYTES + 1,
    )).toBeNull();
  });

  test("accepts only bounded state shapes and rejects active rich HTML", () => {
    // A v1 { html } companion upgrades to the themed v2 { document } on parse.
    expect(parseWorkpieceState("document", { html: "<h1>Brief</h1><p>Safe</p>" })).toEqual({
      document: migrateHtmlToDocument("<h1>Brief</h1><p>Safe</p>")!,
    });
    expect(parseWorkpieceState("document", { html: "<img src=x onerror=alert(1)>" })).toBeNull();
    expect(parseWorkpieceState("document", {
      html: '<a href="jav&#x61;script:alert(1)">click</a>',
    })).toBeNull();
    expect(parseWorkpieceState("document", { html: "<scr&#x69;pt>alert(1)</script>" })).toBeNull();
    expect(parseWorkpieceState("document", {
      html: '<table><tbody><tr><td colspan="2">Safe</td></tr></tbody></table>',
    })).not.toBeNull();
    expect(parseWorkpieceState("document", {
      html: '<a href="https://example.com/?a=1&amp;b=2">Safe link</a>',
    })).not.toBeNull();
    expect(parseWorkpieceState("document", {
      html: '<p href="https://example.com">Wrong element</p>',
    })).toBeNull();
    expect(parseWorkpieceState("document", {
      html: '<table><tbody><tr><td colspan="0">Invalid span</td></tr></tbody></table>',
    })).toBeNull();
    expect(parseWorkpieceState("document", { text: "plain" })).toEqual({ text: "plain" });
    // v1 { csv } upgrades to the canonical v2 { workbook } on parse.
    expect(parseWorkpieceState("spreadsheet", { csv: "name,value\nrun,42" })).toEqual({
      workbook: csvToWorkbook("name,value\nrun,42"),
    });
    expect(parseWorkpieceState("spreadsheet", { html: "<p>wrong</p>" })).toBeNull();
    // A control character in a cell value fails closed.
    expect(parseWorkpieceState("spreadsheet", {
      workbook: {
        schemaVersion: 2,
        activeSheetId: "sheet-1",
        sheets: [{ id: "sheet-1", name: "Sheet 1", rowCount: 1, colCount: 1, cells: { A1: { v: "Bad\0" } } }],
      },
    })).toBeNull();
    // v1 { slides } upgrades to the canonical v2 { deck } on parse.
    expect(parseWorkpieceState("presentation", {
      slides: [{ title: "Intro", body: "Body", notes: "Speaker note" }],
    })).toEqual({
      deck: migrateSlidesToDeck([{ title: "Intro", body: "Body", notes: "Speaker note" }]),
    });
    expect(parseWorkpieceState("presentation", {
      slides: [{ title: "Bad\0", body: "Body" }],
    })).toBeNull();
    expect(parseWorkpieceState("pdf", { pdfText: "Extracted text" })).toEqual({
      pdfText: "Extracted text",
    });
  });

  test("seeds editable text and CSV sources without a companion file", () => {
    expect(buildInitialWorkpieceState({
      kind: "document",
      sourceName: "notes.md",
      sourceBytes: Buffer.from("# Notes"),
    })).toEqual({ text: "# Notes" });
    expect(buildInitialWorkpieceState({
      kind: "spreadsheet",
      sourceName: "metrics.csv",
      sourceBytes: Buffer.from("name,value\nlatency,42"),
    })).toEqual({ workbook: csvToWorkbook("name,value\nlatency,42") });
  });

  test("seeds Office workpieces only from a matching validated companion", () => {
    expect(buildInitialWorkpieceState({
      kind: "document",
      sourceName: "brief.docx",
      sourceBytes: Buffer.from("zip"),
      editable: { name: "brief.html", bytes: Buffer.from("<h1>Brief</h1>") },
    })).toEqual({ document: migrateHtmlToDocument("<h1>Brief</h1>")! });
    expect(buildInitialWorkpieceState({
      kind: "spreadsheet",
      sourceName: "model.xlsx",
      sourceBytes: Buffer.from("zip"),
      editable: { name: "model.csv", bytes: Buffer.from("name,value\nrun,42") },
    })).toEqual({ workbook: csvToWorkbook("name,value\nrun,42") });
    expect(buildInitialWorkpieceState({
      kind: "document",
      sourceName: "brief.docx",
      sourceBytes: Buffer.from("zip"),
      editable: { name: "brief.html", bytes: Buffer.from("<script>alert(1)</script>") },
    })).toBeNull();
    expect(buildInitialWorkpieceState({
      kind: "spreadsheet",
      sourceName: "model.xlsx",
      sourceBytes: Buffer.from("zip"),
      editable: { name: "model.html", bytes: Buffer.from("<p>wrong</p>") },
    })).toBeNull();
  });

  test("seeds presentation and PDF workpieces from explicit safe companions", () => {
    expect(buildInitialWorkpieceState({
      kind: "presentation",
      sourceName: "deck.pptx",
      sourceBytes: Buffer.from("zip"),
      editable: {
        name: "deck.json",
        bytes: Buffer.from(JSON.stringify({ slides: [{ title: "Intro", body: "Body" }] })),
      },
    })).toEqual({ deck: migrateSlidesToDeck([{ title: "Intro", body: "Body" }]) });
    expect(buildInitialWorkpieceState({
      kind: "pdf",
      sourceName: "report.pdf",
      sourceBytes: Buffer.from("%PDF"),
      editable: { name: "report.txt", bytes: Buffer.from("Extracted text") },
    })).toEqual({ pdfText: "Extracted text" });
  });

  test("does not synthesize editable state for native uploads without a validated import", () => {
    expect(buildInitialWorkpieceState({
      kind: "document",
      sourceName: "brief.docx",
      sourceContentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      sourceBytes: Buffer.from("zip"),
    })).toBeNull();
    expect(buildInitialWorkpieceState({
      kind: "spreadsheet",
      sourceName: "model.xlsx",
      sourceContentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      sourceBytes: Buffer.from("zip"),
    })).toBeNull();
    expect(buildInitialWorkpieceState({
      kind: "presentation",
      sourceName: "deck.pptx",
      sourceContentType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      sourceBytes: Buffer.from("zip"),
    })).toBeNull();
    expect(buildInitialWorkpieceState({
      kind: "pdf",
      sourceName: "report.pdf",
      sourceContentType: "application/pdf",
      sourceBytes: Buffer.from("%PDF"),
    })).toBeNull();
  });

  test("exports native formats by default and canonical formats on request", async () => {
    const deckJson = new TextDecoder().decode((await exportWorkpieceState({
      name: "deck.pptx",
      kind: "presentation",
      state: { deck: migrateSlidesToDeck([{ title: "Intro", body: "Body" }]) },
      format: "json",
    })).bytes);
    expect(deckJson).toContain('"schemaVersion": 2');
    expect(deckJson).toContain('"slides"');
    // The exported JSON companion re-parses back into the same title/body deck.
    expect(deckToSlides(JSON.parse(deckJson))).toEqual([{ title: "Intro", body: "Body" }]);
    const pdf = await exportWorkpieceState({
      name: "report.pdf",
      kind: "pdf",
      state: { pdfText: "Extracted text" },
    });
    expect(pdf.filename).toBe("report.pdf");
    expect(pdf.contentType).toBe("application/pdf");
    expect(new TextDecoder().decode(pdf.bytes.slice(0, 4))).toBe("%PDF");

    const text = await exportWorkpieceState({
      name: "report.pdf",
      kind: "pdf",
      state: { pdfText: "Extracted text" },
      format: "text",
    });
    expect(text.filename).toBe("report.txt");
    expect(text.contentType).toBe("text/plain; charset=utf-8");
  });

  test("names unsupported PDF characters and suggests exporting as text", async () => {
    await expect(exportWorkpieceState({
      name: "directions.pdf",
      kind: "pdf",
      state: { pdfText: "Continue →" },
    })).rejects.toMatchObject({
      name: "ArtifactAuthoringError",
      status: 422,
      message:
        'PDF export cannot render these characters: "→" (U+2192); replace them, or export as text',
    } satisfies Partial<ArtifactAuthoringError>);
  });

  test("shows only independently printable PDF characters as glyphs", async () => {
    await expect(exportWorkpieceState({
      name: "hidden.pdf",
      kind: "pdf",
      state: {
        pdfText: "Heart ❤️ accents \u0301\u034F fillers \u3164\uF8FF zero\u200Bwidth",
      },
    })).rejects.toMatchObject({
      status: 422,
      message:
        'PDF export cannot render these characters: "❤" (U+2764), U+FE0F, U+0301, U+034F, U+3164, U+F8FF, U+200B; replace them, or export as text',
    } satisfies Partial<ArtifactAuthoringError>);
  });

  test("bounds the number of unsupported PDF characters in the message", async () => {
    await expect(exportWorkpieceState({
      name: "many.pdf",
      kind: "pdf",
      state: { pdfText: "😀 😃 😄 😁 😆 😅 😂 🤣 😊 😇" },
    })).rejects.toMatchObject({
      status: 422,
      message: expect.stringMatching(
        /"🤣" \(U\+1F923\), and 2 more; replace them, or export as text$/,
      ),
    } satisfies Partial<ArtifactAuthoringError>);
  });

  test("exports rejected PDF text unchanged as text", async () => {
    const state = { pdfText: "Continue → with café and 🚀" };

    await expect(exportWorkpieceState({
      name: "unsupported.pdf",
      kind: "pdf",
      state,
    })).rejects.toMatchObject({
      status: 422,
      message:
        'PDF export cannot render these characters: "→" (U+2192), "🚀" (U+1F680); replace them, or export as text',
    } satisfies Partial<ArtifactAuthoringError>);

    const exported = await exportWorkpieceState({
      name: "unsupported.pdf",
      kind: "pdf",
      state,
      format: "text",
    });

    expect(new TextDecoder().decode(exported.bytes)).toBe(state.pdfText);
  });
});
