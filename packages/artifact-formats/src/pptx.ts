// PPTX rendering and presentation import.

import JSZip from "jszip";
import PptxGenJS from "pptxgenjs";
import {
  DECK_REFERENCE_HEIGHT,
  DEFAULT_DECK_THEME,
  PRESENTATION_SCHEMA_VERSION,
  resolveBlockColor,
  resolveSlideBackground,
  type ArtifactPresentationSlide as PresentationSlide,
  type ArtifactWorkpieceState as WorkpieceState,
  type DeckBackground,
  type DeckBlock,
  type DeckBlockStyle,
  type DeckSlide,
  type DeckTheme,
  type PresentationDeck,
} from "@useagent/artifact-workspace";
import {
  assertBoundedOfficeOutput,
  loadBoundedOfficeZip,
  textForState,
  xmlText,
} from "./shared";

/** The concrete slide object pptxgenjs hands back from `addSlide()`. */
type PptxSlide = ReturnType<InstanceType<typeof PptxGenJS>["addSlide"]>;

// The deck exports onto a 10 x 5.625in (16:9) slide, so a block's percent
// coordinates map to inches by a flat scale and its reference-px font size maps
// to points by the same ratio (5.625in = 405pt over the 1080-tall reference).
const PPTX_SLIDE_WIDTH_IN = 10;
const PPTX_SLIDE_HEIGHT_IN = 5.625;
const PPTX_PT_PER_REF_PX = 405 / DECK_REFERENCE_HEIGHT;

/** A hex color (with or without `#`, 3/4/6/8 digits) to the 6-digit RRGGBB
 * pptxgenjs wants, upper-cased. Falls back to the supplied default. */
function pptxColor(hex: string | undefined, fallback: string): string {
  const raw = (hex ?? "").replace(/^#/, "");
  const six = raw.length === 3
    ? [...raw].map((c) => c + c).join("")
    : raw.length >= 6
    ? raw.slice(0, 6)
    : raw.length === 4
    ? [...raw.slice(0, 3)].map((c) => c + c).join("")
    : "";
  return /^[0-9a-fA-F]{6}$/.test(six) ? six.toUpperCase() : fallback;
}

/** The solid fill color a background maps to in PPTX (gradients export as their
 * start color; images have no solid fill). */
function backgroundFillColor(background: DeckBackground): string | null {
  if (background.type === "color") return pptxColor(background.color, "111111");
  if (background.type === "gradient") return pptxColor(background.from, "111111");
  return null;
}

function applySlideBackground(
  slide: PptxSlide,
  background: DeckBackground,
): void {
  if (background.type === "image" && /^https?:\/\//.test(background.url)) {
    slide.background = { path: background.url };
    return;
  }
  slide.background = { color: backgroundFillColor(background) ?? "111111" };
}

function addDeckBlock(
  pptx: PptxGenJS,
  slide: PptxSlide,
  block: DeckBlock,
  theme: DeckTheme,
): void {
  const x = (block.x / 100) * PPTX_SLIDE_WIDTH_IN;
  const y = (block.y / 100) * PPTX_SLIDE_HEIGHT_IN;
  const w = (block.w / 100) * PPTX_SLIDE_WIDTH_IN;
  const h = (block.h / 100) * PPTX_SLIDE_HEIGHT_IN;

  if (block.type === "image") {
    // Only absolute-URL images can be fetched at export time; positioned assets
    // hosted at a relative path are left out (documented in the fidelity note).
    if (/^https?:\/\//.test(block.content)) {
      slide.addImage({ path: block.content, x, y, w, h });
    }
    return;
  }
  if (block.type === "shape") {
    const radiusIn = ((block.style?.radius ?? 0) / DECK_REFERENCE_HEIGHT) * PPTX_SLIDE_HEIGHT_IN;
    const shapeType = radiusIn > 0 ? pptx.ShapeType.roundRect : pptx.ShapeType.rect;
    slide.addShape(shapeType, {
      x,
      y,
      w,
      h,
      fill: { color: pptxColor(block.style?.fill ?? theme.accent, "7AA2F7") },
      ...(radiusIn > 0 ? { rectRadius: radiusIn } : {}),
    });
    return;
  }
  slide.addText(block.content || " ", {
    x,
    y,
    w,
    h,
    fontFace: "Arial",
    fontSize: Math.max(1, Math.round((block.style?.fontSize ?? 40) * PPTX_PT_PER_REF_PX * 10) / 10),
    color: pptxColor(resolveBlockColor(block, theme).replace(/^#/, ""), "FFFFFF"),
    bold: block.style?.bold ?? block.type === "heading",
    italic: block.style?.italic ?? false,
    align: block.style?.align ?? "left",
    valign: "top",
    fit: "shrink",
  });
}

function renderDeckSlide(pptx: PptxGenJS, deck: PresentationDeck, deckSlide: DeckSlide): void {
  const slide = pptx.addSlide();
  applySlideBackground(slide, resolveSlideBackground(deck, deckSlide));
  for (const block of deckSlide.blocks) addDeckBlock(pptx, slide, block, deck.theme);
  if (deckSlide.notes) slide.addNotes(deckSlide.notes);
}

export async function renderPptx(state: WorkpieceState): Promise<Uint8Array> {
  const pptx = new PptxGenJS();
  pptx.defineLayout({ name: "DECK", width: PPTX_SLIDE_WIDTH_IN, height: PPTX_SLIDE_HEIGHT_IN });
  pptx.layout = "DECK";

  if ("deck" in state) {
    const deck = state.deck;
    const slides = deck.slides.length > 0
      ? deck.slides
      : [{ id: "slide-1", blocks: [] }];
    for (const deckSlide of slides) renderDeckSlide(pptx, deck, deckSlide);
  } else {
    // A non-presentation state exported to PPTX: one dark title slide of its text.
    const slide = pptx.addSlide();
    slide.background = { color: "111111" };
    slide.addText(textForState(state) || " ", {
      x: 0.75,
      y: 0.75,
      w: 8.5,
      h: 4,
      fontFace: "Arial",
      fontSize: 18,
      color: "D8D8D8",
      fit: "shrink",
    });
  }

  const bytes = await pptx.write({ outputType: "nodebuffer" });
  return bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes as ArrayBuffer);
}


// --- PPTX -> native v2 deck import (the reverse of renderPptx) --------------
//
// A structured import that converges a script-generated PPTX to an editable
// native deck ON ARRIVAL. It reads only what the XML PROVES: text boxes (position/
// size/color/bold/align, heading vs body by placeholder type or font size), solid
// rectangle shape fills, and a solid slide background. Everything unrepresentable
// (embedded images, gradients, shapes beyond rects, charts, animations) is dropped
// - the original bytes stay downloadable and the PDF preview keeps the true view.
// EMU/point math mirrors renderPptx exactly so an export -> import round-trips.

const DEFAULT_SLIDE_WIDTH_EMU = 9_144_000; // 10in
const DEFAULT_SLIDE_HEIGHT_EMU = 5_143_500; // 5.625in
const EMU_PER_POINT = 12_700;
/** Above this reference-px font size (and with no placeholder) a text box is a
 * heading. Sits between the body presets (40-44) and the heading presets (84-96). */
const IMPORT_HEADING_MIN_REF_PX = 60;

function importPercent(emu: number, totalEmu: number): number {
  return totalEmu > 0 ? (emu / totalEmu) * 100 : 0;
}

function importClamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value * 100) / 100));
}

/** A declared slide edge in EMU, or null when it is missing, malformed or
 * outside PowerPoint's own 1 to 56 inch range (a 1 EMU height would turn a
 * 20 point run into a 274 million pixel font). */
function importSlideDimension(value: string | undefined): number | null {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 914_400 && parsed <= 51_206_400 ? parsed : null;
}

function importXfrm(
  spXml: string,
): { readonly x: number; readonly y: number; readonly cx: number; readonly cy: number } | null {
  const off = /<a:off x="(-?\d+)" y="(-?\d+)"\s*\/>/.exec(spXml);
  const ext = /<a:ext cx="(\d+)" cy="(\d+)"\s*\/>/.exec(spXml);
  if (!off || !ext) return null;
  return { x: Number(off[1]), y: Number(off[2]), cx: Number(ext[1]), cy: Number(ext[2]) };
}

/** Concatenate a text body's paragraphs into block text (one line per <a:p>). */
function importTextBody(txBody: string): string {
  const paragraphs = txBody.match(/<a:p>[\s\S]*?<\/a:p>/g) ?? [];
  const lines = paragraphs.map((p) =>
    [...p.matchAll(/<a:t>([\s\S]*?)<\/a:t>/g)].map((m) => xmlText(m[1] ?? "")).join("")
  );
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") lines.pop();
  return lines.join("\n");
}

/** Parse one shape into a deck block, or null when it is not representable. */
function importShapeBlock(
  spXml: string,
  id: string,
  slideWidth: number,
  slideHeight: number,
): DeckBlock | null {
  const xf = importXfrm(spXml);
  if (!xf) return null;
  const geometry = {
    x: importClamp(importPercent(xf.x, slideWidth), -20, 120),
    y: importClamp(importPercent(xf.y, slideHeight), -20, 120),
    w: importClamp(importPercent(xf.cx, slideWidth), 1, 140),
    h: importClamp(importPercent(xf.cy, slideHeight), 1, 140),
  };
  const txBody = /<p:txBody>([\s\S]*?)<\/p:txBody>/.exec(spXml)?.[1] ?? "";
  const content = importTextBody(txBody);
  if (content.trim()) {
    const szMatch = /<a:rPr[^>]*\bsz="(\d+)"/.exec(txBody);
    const fontSize = szMatch
      ? Math.round(Number(szMatch[1]) / 100 / (slideHeight / EMU_PER_POINT / DECK_REFERENCE_HEIGHT))
      : undefined;
    const bold = /<a:rPr[^>]*\bb="1"/.test(txBody);
    const colorMatch = /<a:srgbClr val="([0-9A-Fa-f]{6})"/.exec(txBody);
    const alignMatch = /<a:pPr[^>]*\balgn="(l|ctr|r)"/.exec(txBody);
    const align = alignMatch
      ? alignMatch[1] === "ctr" ? "center" : alignMatch[1] === "r" ? "right" : "left"
      : undefined;
    const placeholder = /<p:ph[^>]*\btype="([a-zA-Z]+)"/.exec(spXml)?.[1];
    const heading = placeholder === "title" || placeholder === "ctrTitle" ||
      (!placeholder && (fontSize ?? 0) >= IMPORT_HEADING_MIN_REF_PX);
    const style: DeckBlockStyle = {
      ...(fontSize ? { fontSize } : {}),
      ...(bold ? { bold: true } : {}),
      ...(align ? { align } : {}),
      ...(colorMatch ? { color: `#${colorMatch[1]!.toLowerCase()}` } : {}),
    };
    return {
      id,
      type: heading ? "heading" : "text",
      ...geometry,
      content,
      ...(Object.keys(style).length > 0 ? { style } : {}),
    };
  }
  // A solid rectangle shape (no text). Anything else (gradients, non-rect prstGeom,
  // pictures) is dropped - the original bytes + PDF preview keep it.
  const prst = /<a:prstGeom[^>]*\bprst="([a-zA-Z]+)"/.exec(spXml)?.[1];
  const fill = /<a:solidFill><a:srgbClr val="([0-9A-Fa-f]{6})"/.exec(spXml);
  if (fill && (prst === "rect" || prst === "roundRect")) {
    return { id, type: "shape", ...geometry, content: "", style: { fill: `#${fill[1]!.toLowerCase()}` } };
  }
  return null;
}

function importSlideBackground(slideXml: string): DeckBackground | undefined {
  const bg = /<p:bg>([\s\S]*?)<\/p:bg>/.exec(slideXml)?.[1];
  const color = bg ? /<a:srgbClr val="([0-9A-Fa-f]{6})"/.exec(bg)?.[1] : undefined;
  return color ? { type: "color", color: `#${color.toLowerCase()}` } : undefined;
}

/** Web-previewable image media types the import extracts as artifacts; anything
 * else (emf/wmf/tiff) is left in the original file only. */
const IMPORT_MEDIA_CONTENT_TYPE: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};
/** Honest bounds so one deck cannot spawn unbounded image artifacts. Excess
 * images and oversize bytes are dropped (the importNote states this). */
const MAX_IMPORT_IMAGES = 12;
const MAX_IMPORT_IMAGE_BYTES = 5 * 1024 * 1024;

/** A picture that covers ~the whole slide is the generated background-art case: it
 * maps to the slide's background image, not a positioned block. */
function coversFullSlide(x: number, y: number, w: number, h: number): boolean {
  return x <= 4 && y <= 4 && x + w >= 96 && y + h >= 96;
}

/** A picture placement lifted from a slide: its geometry (percent of the slide),
 * whether it is a full-slide background or a positioned block, and the raw media
 * bytes - to be stored as a linked image artifact by the caller (only the caller
 * has DB + storage) and referenced from a slide background or an image block. */
export interface PptxImportImage {
  readonly slideIndex: number;
  readonly role: "background" | "block";
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly bytes: Uint8Array;
  readonly contentType: string;
}

export interface PptxImportResult {
  /** Text + shape blocks and slide backgrounds; image blocks are added by the
   * caller after it stores each image as an artifact (see `images`). */
  readonly deck: PresentationDeck;
  readonly images: readonly PptxImportImage[];
}

function importMediaContentType(path: string): string | undefined {
  return IMPORT_MEDIA_CONTENT_TYPE[path.split(".").pop()?.toLowerCase() ?? ""];
}

/** Resolve a slide relationship Target (e.g. "../media/image1.png") to its zip
 * entry path (ppt/media/image1.png). */
function resolveMediaPath(target: string): string {
  const cleaned = target.replace(/^\//, "");
  return cleaned.startsWith("../") ? `ppt/${cleaned.slice(3)}` : `ppt/slides/${cleaned}`;
}

/** Map a slide's image relationship ids to their media zip paths. */
async function slideImageRels(zip: JSZip, slideFile: string): Promise<Map<string, string>> {
  const relsPath = slideFile.replace(/([^/]+)$/, "_rels/$1.rels");
  const xml = await zip.file(relsPath)?.async("string");
  const map = new Map<string, string>();
  if (!xml) return map;
  for (const rel of xml.matchAll(/<Relationship\b[^>]*?\/?>/g)) {
    const seg = rel[0];
    const id = /\bId="([^"]+)"/.exec(seg)?.[1];
    const target = /\bTarget="([^"]+)"/.exec(seg)?.[1];
    const type = /\bType="([^"]+)"/.exec(seg)?.[1] ?? "";
    if (id && target && (/image/i.test(type) || /(?:^|\/)media\//.test(target))) {
      map.set(id, resolveMediaPath(target));
    }
  }
  return map;
}

async function importSlideImages(
  zip: JSZip,
  slideXml: string,
  slideFile: string,
  slideIndex: number,
  slideWidth: number,
  slideHeight: number,
  budget: { remaining: number },
): Promise<PptxImportImage[]> {
  if (!slideXml.includes("<p:pic>")) return [];
  const rels = await slideImageRels(zip, slideFile);
  if (rels.size === 0) return [];
  const images: PptxImportImage[] = [];
  let slideHasBackground = false;
  for (const pic of slideXml.matchAll(/<p:pic>([\s\S]*?)<\/p:pic>/g)) {
    if (budget.remaining <= 0) break;
    const seg = pic[1] ?? "";
    const xf = importXfrm(seg);
    const embed = /<a:blip[^>]*\br:embed="([^"]+)"/.exec(seg)?.[1];
    if (!xf || !embed) continue;
    const mediaPath = rels.get(embed);
    if (!mediaPath) continue;
    const contentType = importMediaContentType(mediaPath);
    if (!contentType) continue; // non-web image (emf/wmf/...): left in the original only
    const bytes = await zip.file(mediaPath)?.async("uint8array");
    if (!bytes || bytes.byteLength === 0 || bytes.byteLength > MAX_IMPORT_IMAGE_BYTES) continue;
    const x = importClamp(importPercent(xf.x, slideWidth), -20, 120);
    const y = importClamp(importPercent(xf.y, slideHeight), -20, 120);
    const w = importClamp(importPercent(xf.cx, slideWidth), 1, 140);
    const h = importClamp(importPercent(xf.cy, slideHeight), 1, 140);
    // The first full-slide picture is the background (generated background art);
    // every other picture is a positioned block.
    const isBackground = !slideHasBackground && coversFullSlide(x, y, w, h);
    if (isBackground) slideHasBackground = true;
    images.push({
      slideIndex,
      role: isBackground ? "background" : "block",
      x,
      y,
      w,
      h,
      bytes,
      contentType,
    });
    budget.remaining -= 1;
  }
  return images;
}

/** Structured import of a PPTX into a native v2 deck plus its extracted image
 * media, or null when nothing meaningful (no text boxes and no images) can be
 * parsed - in which case the caller keeps the file download-only exactly as
 * before. The deck carries text + shape blocks and slide backgrounds; the caller
 * stores each image as an artifact and adds the image blocks. The result is still
 * funnelled through the shared deck validator by the caller. */
export async function extractPptxDeck(bytes: Uint8Array): Promise<PptxImportResult | null> {
  const zip = await loadBoundedOfficeZip(bytes);
  const presentation = await zip.file("ppt/presentation.xml")?.async("string");
  const sldSz = presentation
    ? /<p:sldSz[^>]*\bcx="(\d+)"[^>]*\bcy="(\d+)"/.exec(presentation)
    : null;
  // Both edges come from one declaration, so a bad one sends both back to the
  // canonical size; mixing a real width with a default height would skew every
  // shape on the slide.
  const declaredWidth = importSlideDimension(sldSz?.[1]);
  const declaredHeight = importSlideDimension(sldSz?.[2]);
  const slideWidth = declaredWidth !== null && declaredHeight !== null ? declaredWidth : DEFAULT_SLIDE_WIDTH_EMU;
  const slideHeight = declaredWidth !== null && declaredHeight !== null ? declaredHeight : DEFAULT_SLIDE_HEIGHT_EMU;

  const slideFiles = Object.keys(zip.files)
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
    .toSorted((a, b) => a.localeCompare(b, undefined, { numeric: true }));

  const slides: DeckSlide[] = [];
  const images: PptxImportImage[] = [];
  const imageBudget = { remaining: MAX_IMPORT_IMAGES };
  let textBlockCount = 0;
  for (let index = 0; index < slideFiles.length; index += 1) {
    const slideFile = slideFiles[index]!;
    const xml = await zip.file(slideFile)?.async("string");
    if (!xml) continue;
    const shapes = [...xml.matchAll(/<p:sp>([\s\S]*?)<\/p:sp>/g)];
    const blocks: DeckBlock[] = [];
    for (let s = 0; s < shapes.length; s += 1) {
      const block = importShapeBlock(shapes[s]![1] ?? "", `slide-${index + 1}-block-${s + 1}`, slideWidth, slideHeight);
      if (!block) continue;
      blocks.push(block);
      if (block.type === "heading" || block.type === "text") textBlockCount += 1;
    }
    const background = importSlideBackground(xml);
    slides.push({ id: `slide-${index + 1}`, blocks, ...(background ? { background } : {}) });
    images.push(
      ...(await importSlideImages(zip, xml, slideFile, index, slideWidth, slideHeight, imageBudget)),
    );
  }
  // Nothing meaningful parsed (no text and no images): skip import entirely.
  if (textBlockCount === 0 && images.length === 0) return null;
  const deck: PresentationDeck = {
    schemaVersion: PRESENTATION_SCHEMA_VERSION,
    theme: DEFAULT_DECK_THEME,
    slides,
  };
  assertBoundedOfficeOutput(deck);
  return { deck, images };
}

export async function extractPptxSlides(bytes: Uint8Array): Promise<PresentationSlide[]> {
  const zip = await loadBoundedOfficeZip(bytes);
  const slideFiles = Object.keys(zip.files)
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
    .toSorted((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const slides: PresentationSlide[] = [];
  for (const name of slideFiles) {
    const xml = await zip.file(name)?.async("string");
    if (!xml) continue;
    const texts = [...xml.matchAll(/<a:t[^>]*>(.*?)<\/a:t>/gs)]
      .map((match) => xmlText(match[1] ?? "").trim())
      .filter(Boolean);
    slides.push({
      title: texts[0] ?? "Slide",
      body: texts.slice(1).join("\n"),
    });
  }
  assertBoundedOfficeOutput({ slides });
  return slides;
}

