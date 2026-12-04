// PDF rendering and page operations.

import { PDFDocument, type PDFFont, StandardFonts, rgb } from "pdf-lib";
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


type WrappedPiece = Readonly<{ text: string; width: number }>;
const MAX_TITLE_LINES = 3;

function breakWord(
  word: string,
  maxWidth: number,
  characterWidth: (character: string) => number,
): WrappedPiece[] {
  const lines: WrappedPiece[] = [];
  let line = "";
  let lineWidth = 0;
  for (const character of word) {
    const width = characterWidth(character);
    if (line && lineWidth + width > maxWidth) {
      lines.push({ text: line, width: lineWidth });
      line = character;
      lineWidth = width;
    } else {
      line += character;
      lineWidth += width;
    }
  }
  if (line) lines.push({ text: line, width: lineWidth });
  return lines;
}

function wrapText(text: string, font: PDFFont, size: number, maxWidth: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length === 0) return [""];

  const characterWidths = new Map<string, number>();
  const characterWidth = (character: string): number => {
    const cached = characterWidths.get(character);
    if (cached !== undefined) return cached;
    const width = font.widthOfTextAtSize(character, size);
    characterWidths.set(character, width);
    return width;
  };
  const textWidth = (value: string): number => {
    let width = 0;
    for (const character of value) width += characterWidth(character);
    return width;
  };
  const spaceWidth = characterWidth(" ");
  const lines: string[] = [];
  let line = "";
  let lineWidth = 0;
  for (const word of words) {
    const wordWidth = textWidth(word);
    if (wordWidth > maxWidth) {
      if (line) lines.push(line);
      const pieces = breakWord(word, maxWidth, characterWidth);
      for (let index = 0; index < pieces.length - 1; index += 1) {
        lines.push(pieces[index]!.text);
      }
      const lastPiece = pieces.at(-1);
      line = lastPiece?.text ?? "";
      lineWidth = lastPiece?.width ?? 0;
      continue;
    }

    const candidateWidth = line ? lineWidth + spaceWidth + wordWidth : wordWidth;
    if (line && candidateWidth > maxWidth) {
      lines.push(line);
      line = word;
      lineWidth = wordWidth;
    } else {
      line = line ? `${line} ${word}` : word;
      lineWidth = candidateWidth;
    }
  }
  lines.push(line);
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
  const paragraphs = textForState(state).split(/\n/).map((paragraph) =>
    paragraph.split(/\s+/).filter(Boolean).join(" ")
  );
  const unsupportedCharacters = new Set<string>();
  for (const [index, paragraph] of paragraphs.entries()) {
    const characterSet = index === 0 ? boldSupportedCharacters : supportedCharacters;
    for (const character of paragraph) {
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
  const maxWidth = page.getWidth() - margin * 2;
  const lines = paragraphs.flatMap((paragraph, index) => {
    if (index !== 0) {
      return wrapText(paragraph, font, 11, maxWidth).map((text) => ({ text, title: false }));
    }
    const titleLines = wrapText(paragraph, bold, 16, maxWidth);
    if (titleLines.length <= MAX_TITLE_LINES) {
      return titleLines.map((text) => ({ text, title: true }));
    }
    const firstLine = titleLines[0]!;
    // The first wrapped line is a prefix of the whitespace-normalized paragraph.
    const remainder = paragraph.slice(firstLine.length).trimStart();
    return [
      { text: firstLine, title: true },
      ...wrapText(remainder, font, 11, maxWidth).map((text) => ({ text, title: false })),
    ];
  });
  let y = page.getHeight() - margin;
  for (const [index, line] of lines.entries()) {
    if (y < margin) {
      page = pdf.addPage([612, 792]);
      y = page.getHeight() - margin;
    }
    page.drawText(line.text || " ", {
      x: margin,
      y,
      size: line.title ? 16 : 11,
      font: line.title ? bold : font,
      color: rgb(0.1, 0.1, 0.1),
    });
    y -= line.title && lines[index + 1]?.title ? lineHeight + 4 : line.title ? lineHeight + 8 : lineHeight;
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


