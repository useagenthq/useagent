// Public artifact format exports and render dispatch.

import {
  DOCX_CONTENT_TYPE,
  PDF_CONTENT_TYPE,
  PPTX_CONTENT_TYPE,
  XLSX_CONTENT_TYPE,
  type ArtifactPresentationSlide as PresentationSlide,
  type ArtifactWorkpieceState as WorkpieceState,
} from "@useagent/artifact-workspace";
import { renderDocx } from "./docx";
import { renderPdf } from "./pdf";
import { renderPptx } from "./pptx";
import { encoder, textForState, type FormatExport } from "./shared";
import { renderXlsx } from "./xlsx";

export {
  DOCX_CONTENT_TYPE,
  PDF_CONTENT_TYPE,
  PPTX_CONTENT_TYPE,
  XLSX_CONTENT_TYPE,
  type PresentationSlide,
  type WorkpieceState,
};

export {
  ARTIFACT_BUNDLE_CONTENT_TYPE,
  buildArtifactBundle,
  type ArtifactBundleEntry,
} from "./bundle";
export { extractDocxText } from "./docx";
export {
  applyPdfPageOperation,
  PdfPageOperationError,
  pdfPageCount,
  UnsupportedPdfUnicodeError,
  type PdfPageOperation,
} from "./pdf";
export {
  extractPptxDeck,
  extractPptxSlides,
  type PptxImportImage,
  type PptxImportResult,
} from "./pptx";
export type { FormatExport } from "./shared";
export { extractXlsxWorkbook } from "./xlsx";

export type NativeArtifactFormat = "docx" | "xlsx" | "pptx" | "pdf";
export type CanonicalArtifactFormat = "text" | "html" | "csv" | "json";
export type ArtifactExportFormat = NativeArtifactFormat | CanonicalArtifactFormat;

function renderCanonical(state: WorkpieceState, format: CanonicalArtifactFormat): FormatExport {
  if (format === "html") {
    const html = "document" in state
      ? state.document.html
      : `<p>${textForState(state).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll("\n", "<br>")}</p>`;
    return { bytes: encoder.encode(html), contentType: "text/html; charset=utf-8", extension: "html" };
  }
  if (format === "csv") {
    return {
      bytes: encoder.encode(textForState(state)),
      contentType: "text/csv; charset=utf-8",
      extension: "csv",
    };
  }
  if (format === "json") {
    return {
      bytes: encoder.encode("deck" in state ? JSON.stringify(state.deck, null, 2) : "{}"),
      contentType: "application/json; charset=utf-8",
      extension: "json",
    };
  }
  return {
    bytes: encoder.encode(textForState(state)),
    contentType: "text/plain; charset=utf-8",
    extension: "txt",
  };
}

async function renderNative(state: WorkpieceState, format: NativeArtifactFormat): Promise<FormatExport> {
  if (format === "docx") {
    return { bytes: await renderDocx(state), contentType: DOCX_CONTENT_TYPE, extension: "docx" };
  }
  if (format === "xlsx") {
    return { bytes: await renderXlsx(state), contentType: XLSX_CONTENT_TYPE, extension: "xlsx" };
  }
  if (format === "pptx") {
    return { bytes: await renderPptx(state), contentType: PPTX_CONTENT_TYPE, extension: "pptx" };
  }
  return { bytes: await renderPdf(state), contentType: PDF_CONTENT_TYPE, extension: "pdf" };
}

export async function renderArtifactExport(
  state: WorkpieceState,
  format: ArtifactExportFormat,
): Promise<FormatExport> {
  return format === "docx" || format === "xlsx" || format === "pptx" || format === "pdf"
    ? renderNative(state, format)
    : renderCanonical(state, format);
}
