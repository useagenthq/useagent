// Shared helpers for artifact rendering and Office imports.

import JSZip from "jszip";
import {
  deckToSlides,
  MAX_RICH_WORKPIECE_SOURCE_BYTES,
  MAX_WORKPIECE_STATE_BYTES,
  workbookToCsv,
  type ArtifactWorkpieceState as WorkpieceState,
} from "@useagent/artifact-workspace";

export interface FormatExport {
  readonly bytes: Uint8Array;
  readonly contentType: string;
  readonly extension: string;
  /** XLSX, only when the export reached its formula bound
   *  (XLSX_EXPORT_MAX_CELL_READS): the cells formatted from their stored value. */
  readonly cellsPastFormulaBound?: number;
}

export const encoder = new TextEncoder();
const MAX_OFFICE_DECOMPRESSED_BYTES = 50_000_000;

type SizedZipEntry = JSZip.JSZipObject & {
  readonly _data?: { readonly uncompressedSize?: unknown };
};

export async function loadBoundedOfficeZip(bytes: Uint8Array): Promise<JSZip> {
  if (bytes.byteLength > MAX_RICH_WORKPIECE_SOURCE_BYTES) {
    throw new Error("Office archive exceeds compressed size limit");
  }
  const zip = await JSZip.loadAsync(bytes);
  let decompressedBytes = 0;
  for (const entry of Object.values(zip.files)) {
    if (entry.dir) continue;
    const size = (entry as SizedZipEntry)._data?.uncompressedSize;
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) {
      throw new Error("Office archive has invalid size metadata");
    }
    decompressedBytes += size;
    if (decompressedBytes > MAX_OFFICE_DECOMPRESSED_BYTES) {
      throw new Error("Office archive exceeds decompressed size limit");
    }
  }
  return zip;
}

export function assertBoundedOfficeOutput(state: unknown): void {
  if (encoder.encode(JSON.stringify(state)).byteLength > MAX_WORKPIECE_STATE_BYTES) {
    throw new Error("Office import exceeds output size limit");
  }
}

const textEntities: Readonly<Record<string, string>> = {
  "&nbsp;": " ",
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&apos;": "'",
  "&#39;": "'",
};

function decodeTextEntity(entity: string): string {
  return textEntities[entity] ?? entity;
}

function plainTextFromHtml(html: string): string {
  return html
    .replace(/<\s*br\s*\/?\s*>/gi, "\n")
    .replace(/<\s*\/\s*(p|div|h[1-6]|li|tr)\s*>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&(?:nbsp|amp|lt|gt|quot|#39);/g, decodeTextEntity)
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function textForState(state: WorkpieceState): string {
  if ("text" in state) return state.text;
  if ("document" in state) return plainTextFromHtml(state.document.html);
  if ("workbook" in state) return workbookToCsv(state.workbook);
  if ("pdfText" in state) return state.pdfText;
  // Presentation: flatten the deck to title/body/notes text for the non-native
  // canonical exports (docx/pdf/text/html) that a deck may be shared through.
  return deckToSlides(state.deck)
    .map((slide) => [slide.title, slide.body, slide.notes].filter(Boolean).join("\n"))
    .join("\n\n");
}


export function xmlText(value: string): string {
  return value.replace(/&(?:lt|gt|amp|quot|apos);/g, decodeTextEntity);
}


const IMPORT_CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g;

export function stripControl(value: string): string {
  return value.replace(IMPORT_CONTROL_CHARS, " ");
}

