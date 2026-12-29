# @useagent/artifact-formats

Native artifact conversion helpers for UseAgent's document workspace.

This package owns format-specific byte rendering, structured Office import,
bounded text extraction, and PDF page operations for browser-authored
workpieces. It is deliberately separate from the backend control plane and
frontend editor state so every runtime uses the same DOCX/XLSX/PPTX/PDF
behavior.

Artifact MIME constants and workpiece state types are imported from and
re-exported through the internal `@useagent/artifact-workspace` dependency. That
browser-safe package is the canonical owner; this package only owns native
format conversion.

`renderArtifactExport` is the sole public create/export rendering entry point;
format-specific render helpers remain internal implementation details. Import,
PDF page, and bundle helpers are exported separately. `buildArtifactBundle`
packages multiple artifacts' bytes into a single ZIP. Directory parts and ASCII
control characters (U+0000 to U+001F and DEL) are removed from entry names.
Names that would collide, compared case-insensitively and the way Windows
compares file names, are disambiguated. Names are shortened to 255 UTF-8 bytes,
keeping the extension when it fits.

## Current Contract

| Format | Create/export | Import/extract | Notes |
|---|---:|---:|---|
| DOCX | `renderArtifactExport` | `extractDocxText` | Rich-HTML document state exports headings, bold, italic, underline, lists, hyperlinks, tables, and supported theme colors and backgrounds; other state exports markdown-style paragraphs. Import returns raw text and does not reconstruct formatting. |
| XLSX | `renderArtifactExport` | `extractXlsxWorkbook` | Exports workbook worksheets, formulas, supported cell styles, and column widths. Other state exports as flattened text parsed as CSV in one sheet named "Sheet 1". Import retains cell values, formulas and cached results, supported styles, and column widths, capped at 20 worksheets, 10,000 rows, and 256 columns; content beyond those limits is dropped. Charts, pivots, and conditional formatting are dropped. |
| PPTX | `renderArtifactExport` | `extractPptxDeck`, `extractPptxSlides` | Exports positioned text, rectangle and rounded-rectangle shapes, color backgrounds, speaker notes, and absolute `http(s)` URL image blocks and `http(s)` image backgrounds fetched at export time; relative image URLs are skipped. Other state exports as one slide of text. Structured import keeps the slide order of the presentation's slide list and recovers text placement and supported styling, the solid fill of empty rectangles and rounded rectangles, solid backgrounds, inherited placeholder geometry, and bounded PNG, JPEG, GIF, and WebP images; a gradient background imports as its first `<a:srgbClr>` stop. Any shape that holds text imports as a text block without its fill, and other empty shapes are dropped. Rounded corners, italic, notes, charts, and animations are not imported; unsupported image types and images beyond the count or size bounds are dropped. |
| PDF | `renderArtifactExport` | `pdfPageCount`, `applyPdfPageOperation` | Exports text with built-in PDF fonts. A character outside the fonts' set makes export throw `UnsupportedPdfUnicodeError` with code PDF_UNSUPPORTED_UNICODE. Existing PDFs can be counted and structurally reordered or have pages deleted while preserving copied page content. Uploaded PDF text extraction and page-content editing are not provided. |
| HTML, text, CSV, JSON | `renderArtifactExport` | N/A | HTML preserves document HTML or escapes flattened state text; text and CSV export flattened state text; JSON exports deck state and otherwise emits an empty object. No canonical-format import helpers are provided. |
| ZIP bundle | `buildArtifactBundle` | N/A | Packages many artifacts into one flat archive using the entry-name cleaning, collision handling, and 255-byte limit described above. |

## Non-Goals

- No tenant, user, run, or artifact database access.
- No full-fidelity Office roundtrip claims. Imports preserve only the bounded
  structures listed above and drop unsupported content as documented.
- No browser UI code.

## Verification

Run from this package:

```sh
bun run test
bun run typecheck
```
