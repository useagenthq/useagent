// PDF rendering and page operations.

import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import { type ArtifactWorkpieceState as WorkpieceState } from "@useagent/artifact-workspace";
import { textForState } from "./shared";

export class UnsupportedPdfUnicodeError extends Error {
  readonly code = "PDF_UNSUPPORTED_UNICODE";
  readonly unsupportedCharacters: readonly string[];

  constructor(unsupportedCharacters: readonly string[]) {
    super(
      `PDF export cannot render these characters without a Unicode font: ${unsupportedCharacters.join(" ")}`,
    );
    this.name = "UnsupportedPdfUnicodeError";
    this.unsupportedCharacters = Object.freeze([...unsupportedCharacters]);
  }
}


function wrapText(text: string, maxChars: number): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split(/\n/)) {
    let line = "";
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      if (`${line} ${word}`.trim().length > maxChars && line) {
        lines.push(line);
        line = word;
      } else {
        line = `${line} ${word}`.trim();
      }
    }
    lines.push(line);
  }
  return lines;
}

// pdf-lib stamps the wall clock into CreationDate/ModDate by default, so the same input
// would hash to a new storage key every second. Every PDF we write is content-addressed.
const CLOCK_FREE = { updateMetadata: false } as const;

export async function renderPdf(state: WorkpieceState): Promise<Uint8Array> {
  const pdf = await PDFDocument.create(CLOCK_FREE);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const supportedCharacters = new Set(font.getCharacterSet());
  const boldSupportedCharacters = new Set(bold.getCharacterSet());
  const margin = 54;
  const lineHeight = 16;
  const lines = wrapText(textForState(state), 86);
  const unsupportedCharacters = new Set<string>();
  for (const [index, line] of lines.entries()) {
    const characterSet = index === 0 ? boldSupportedCharacters : supportedCharacters;
    for (const character of line) {
      const codePoint = character.codePointAt(0);
      if (codePoint === undefined || !characterSet.has(codePoint)) {
        unsupportedCharacters.add(character);
      }
    }
  }
  if (unsupportedCharacters.size > 0) {
    throw new UnsupportedPdfUnicodeError([...unsupportedCharacters]);
  }

  let page = pdf.addPage([612, 792]);
  let y = page.getHeight() - margin;
  for (const [index, line] of lines.entries()) {
    if (y < margin) {
      page = pdf.addPage([612, 792]);
      y = page.getHeight() - margin;
    }
    page.drawText(line || " ", {
      x: margin,
      y,
      size: index === 0 ? 16 : 11,
      font: index === 0 ? bold : font,
      color: rgb(0.1, 0.1, 0.1),
      maxWidth: page.getWidth() - margin * 2,
    });
    y -= index === 0 ? lineHeight + 8 : lineHeight;
  }
  return pdf.save();
}


/** A structural, content-agnostic page operation over an existing PDF. Reorder
 * takes a full permutation of the current page indices; delete removes a set of
 * pages. Neither reads or rewrites the text or drawing inside a page, so page
 * structure is preserved even on PDFs useAgent did not author. */
export type PdfPageOperation =
  | Readonly<{ type: "reorder"; order: readonly number[] }>
  | Readonly<{ type: "delete"; pages: readonly number[] }>;

export class PdfPageOperationError extends Error {
  readonly code = "PDF_PAGE_OPERATION_INVALID";

  constructor(message: string) {
    super(message);
    this.name = "PdfPageOperationError";
  }
}

async function loadPdfForPageOps(bytes: Uint8Array): Promise<PDFDocument> {
  try {
    return await PDFDocument.load(bytes);
  } catch {
    throw new PdfPageOperationError("input is not a readable PDF");
  }
}

export async function pdfPageCount(bytes: Uint8Array): Promise<number> {
  return (await loadPdfForPageOps(bytes)).getPageCount();
}

function resolvedPageOrder(operation: PdfPageOperation, pageCount: number): number[] {
  const inRange = (index: number) => Number.isInteger(index) && index >= 0 && index < pageCount;
  if (operation.type === "reorder") {
    if (operation.order.length !== pageCount) {
      throw new PdfPageOperationError(`reorder needs exactly ${pageCount} page indices`);
    }
    const seen = new Set<number>();
    for (const index of operation.order) {
      if (!inRange(index)) throw new PdfPageOperationError(`page index ${index} is out of range`);
      if (seen.has(index)) throw new PdfPageOperationError(`page index ${index} is duplicated`);
      seen.add(index);
    }
    return [...operation.order];
  }
  if (operation.pages.length === 0) {
    throw new PdfPageOperationError("delete needs at least one page index");
  }
  const removed = new Set<number>();
  for (const index of operation.pages) {
    if (!inRange(index)) throw new PdfPageOperationError(`page index ${index} is out of range`);
    removed.add(index);
  }
  const kept = Array.from({ length: pageCount }, (_, index) => index).filter(
    (index) => !removed.has(index),
  );
  if (kept.length === 0) throw new PdfPageOperationError("cannot delete every page");
  return kept;
}

/** Apply a page reorder or delete to PDF bytes, returning fresh PDF bytes with
 * the surviving pages copied in the requested order. Pure: same input bytes and
 * operation always yield the same bytes, and the source bytes are untouched. */
export async function applyPdfPageOperation(
  bytes: Uint8Array,
  operation: PdfPageOperation,
): Promise<Uint8Array> {
  const source = await loadPdfForPageOps(bytes);
  const order = resolvedPageOrder(operation, source.getPageCount());
  const output = await PDFDocument.create(CLOCK_FREE);
  const pages = await output.copyPages(source, order);
  for (const page of pages) output.addPage(page);
  return output.save();
}


