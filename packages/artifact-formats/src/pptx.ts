// PPTX rendering and presentation import.

import JSZip from "jszip";
import PptxGenJS from "pptxgenjs";
import { SaxesParser, type SaxesTagNS } from "saxes";
import {
  DECK_REFERENCE_HEIGHT,
  DEFAULT_DECK_THEME,
  deckBlockFontSize,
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
    fontSize: Math.max(1, Math.round(deckBlockFontSize(block) * PPTX_PT_PER_REF_PX * 10) / 10),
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

interface ImportXfrm {
  readonly x: number;
  readonly y: number;
  readonly cx: number;
  readonly cy: number;
}

function importXfrmParts(spXml: string): {
  readonly off: Pick<ImportXfrm, "x" | "y"> | null;
  readonly ext: Pick<ImportXfrm, "cx" | "cy"> | null;
} {
  const off = /<a:off x="(-?\d+)" y="(-?\d+)"\s*\/>/.exec(spXml);
  const ext = /<a:ext cx="(\d+)" cy="(\d+)"\s*\/>/.exec(spXml);
  return {
    off: off ? { x: Number(off[1]), y: Number(off[2]) } : null,
    ext: ext ? { cx: Number(ext[1]), cy: Number(ext[2]) } : null,
  };
}

function importXfrm(spXml: string): ImportXfrm | null {
  const { off, ext } = importXfrmParts(spXml);
  return off && ext ? { ...off, ...ext } : null;
}

interface ImportPlaceholder {
  readonly xml: string;
  readonly idx?: string;
  readonly type?: string;
}

function importPlaceholder(spXml: string): ImportPlaceholder | null {
  const ph = /<p:ph\b([^>]*)\/?\s*>/.exec(spXml)?.[1];
  if (ph === undefined) return null;
  const idx = /\bidx="([^"]+)"/.exec(ph)?.[1];
  const type = /\btype="([^"]+)"/.exec(ph)?.[1];
  return {
    xml: spXml,
    ...(idx !== undefined ? { idx } : {}),
    ...(type !== undefined ? { type } : {}),
  };
}

function importPlaceholderType(type: string | undefined): string {
  return type ?? "obj";
}

function importPlaceholderShapes(xml: string): ImportPlaceholder[] {
  return [...xml.matchAll(/<p:sp>([\s\S]*?)<\/p:sp>/g)]
    .map((match) => importPlaceholder(match[1] ?? ""))
    .filter((placeholder): placeholder is ImportPlaceholder => placeholder !== null);
}

function importPlaceholderTypesMatch(
  left: string | undefined,
  right: string | undefined,
): boolean {
  const leftType = importPlaceholderType(left);
  const rightType = importPlaceholderType(right);
  const leftIsTitle = leftType === "title" || leftType === "ctrTitle";
  const rightIsTitle = rightType === "title" || rightType === "ctrTitle";
  return leftIsTitle || rightIsTitle ? leftIsTitle && rightIsTitle : leftType === rightType;
}

function matchSlidePlaceholder(
  placeholder: ImportPlaceholder,
  candidates: readonly ImportPlaceholder[],
): ImportPlaceholder | undefined {
  if (placeholder.idx !== undefined) {
    const byIdx = candidates.find((candidate) => candidate.idx === placeholder.idx);
    if (byIdx) return byIdx;
  }
  const byType = candidates.filter((candidate) =>
    importPlaceholderTypesMatch(placeholder.type, candidate.type)
  );
  return byType.length === 1 ? byType[0] : undefined;
}

function masterPlaceholderGroup(type: string | undefined): string {
  const placeholderType = importPlaceholderType(type);
  if (placeholderType === "title" || placeholderType === "ctrTitle") return "title";
  if (["dt", "ftr", "sldNum", "hdr"].includes(placeholderType)) return placeholderType;
  return "body";
}

function matchMasterPlaceholder(
  layoutPlaceholder: ImportPlaceholder,
  candidates: readonly ImportPlaceholder[],
): ImportPlaceholder | undefined {
  const group = masterPlaceholderGroup(layoutPlaceholder.type);
  return candidates.find((candidate) => masterPlaceholderGroup(candidate.type) === group);
}

function importsOnlyWithOwnXfrm(type: string | undefined): boolean {
  return ["dt", "ftr", "sldNum", "hdr"].includes(importPlaceholderType(type));
}

function defaultPlaceholderXfrm(
  type: string | undefined,
  slideWidth: number,
  slideHeight: number,
): ImportXfrm {
  const placeholderType = importPlaceholderType(type);
  const title = placeholderType === "title" || placeholderType === "ctrTitle";
  const subtitle = placeholderType === "subTitle";
  const x = title ? 0.05 : 0.1;
  const y = title ? 0.05 : subtitle ? 0.25 : 0.3;
  const w = title ? 0.9 : 0.8;
  const h = title ? 0.2 : subtitle ? 0.2 : 0.55;
  return {
    x: Math.round(slideWidth * x),
    y: Math.round(slideHeight * y),
    cx: Math.round(slideWidth * w),
    cy: Math.round(slideHeight * h),
  };
}

function importPlaceholderXfrm(
  slidePlaceholder: ImportPlaceholder,
  layoutPlaceholder: ImportPlaceholder | undefined,
  masterPlaceholder: ImportPlaceholder | undefined,
  slideWidth: number,
  slideHeight: number,
): ImportXfrm {
  const fallback = defaultPlaceholderXfrm(slidePlaceholder.type, slideWidth, slideHeight);
  const slide = importXfrmParts(slidePlaceholder.xml);
  const layout = importXfrmParts(layoutPlaceholder?.xml ?? "");
  const master = importXfrmParts(masterPlaceholder?.xml ?? "");
  const off = slide.off ?? layout.off ?? master.off ?? fallback;
  const ext = slide.ext ?? layout.ext ?? master.ext ?? fallback;
  return {
    x: off.x,
    y: off.y,
    cx: ext.cx,
    cy: ext.cy,
  };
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
  inheritedXfrm?: ImportXfrm,
): DeckBlock | null {
  const xf = importXfrm(spXml) ?? inheritedXfrm ?? null;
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

function resolveRelatedPartPath(partPath: string, target: string): string {
  const segments = target.startsWith("/") ? [] : partPath.split("/").slice(0, -1);
  for (const segment of target.replace(/^\/+/, "").split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") segments.pop();
    else segments.push(segment);
  }
  return segments.join("/");
}

async function relatedPartPath(
  zip: JSZip,
  partPath: string,
  relationshipType: string,
): Promise<string | undefined> {
  const relsPath = partPath.replace(/([^/]+)$/, "_rels/$1.rels");
  const xml = await zip.file(relsPath)?.async("string");
  if (!xml) return undefined;
  for (const rel of xml.matchAll(/<Relationship\b[^>]*?\/?\s*>/g)) {
    const segment = rel[0];
    const type = /\bType="([^"]+)"/.exec(segment)?.[1];
    const target = /\bTarget="([^"]+)"/.exec(segment)?.[1];
    if (target && type?.endsWith(`/${relationshipType}`)) {
      return resolveRelatedPartPath(partPath, target);
    }
  }
  return undefined;
}

// Each Office namespace has a Transitional (usual) and a Strict spelling.
const PRESENTATION_NAMESPACES = [
  "http://schemas.openxmlformats.org/presentationml/2006/main",
  "http://purl.oclc.org/ooxml/presentationml/main",
];
const OFFICE_RELATIONSHIP_NAMESPACES = [
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
  "http://purl.oclc.org/ooxml/officeDocument/relationships",
];
const PACKAGE_RELATIONSHIPS_NAMESPACE = "http://schemas.openxmlformats.org/package/2006/relationships";

/** The parser searches every open element for a prefix, so deep nesting costs
 * quadratic time. A normal presentation part nests far less than this. */
const MAX_XML_DEPTH = 64;

/** The slide list and its relationships take about 200 characters a slide, so
 * this holds some 5,000 slides. Both are parsed on the caller's thread: longer
 * ones are no deck's, and the file number order stands. */
const MAX_SLIDE_ORDER_CHARS = 1_000_000;

/** Walk an XML part's elements, handing over each open tag with the open tags
 * around it. Throws on malformed XML and on extreme nesting. */
function walkXmlElements(
  xml: string,
  onElement: (tag: SaxesTagNS, ancestors: readonly SaxesTagNS[]) => void,
): void {
  const parser = new SaxesParser({ xmlns: true });
  const ancestors: SaxesTagNS[] = [];
  parser.on("opentag", (tag) => {
    onElement(tag, ancestors);
    ancestors.push(tag);
    if (ancestors.length > MAX_XML_DEPTH) throw new Error("XML part is nested too deeply");
  });
  parser.on("closetag", () => ancestors.pop());
  parser.write(xml).close();
}

/** The relationship ids in the presentation's own slide list, in deck order. The
 * full path keeps out the section lists PowerPoint stores in extensions, which
 * use the same element names. */
function slideRelationshipIds(presentation: string): string[] {
  const ids: string[] = [];
  walkXmlElements(presentation, (tag, ancestors) => {
    const path = [...ancestors.slice(0, 3), tag];
    const names = ["presentation", "sldIdLst", "sldId"];
    if (path.length !== names.length) return;
    if (!path.every(({ local, uri }, i) => local === names[i] && PRESENTATION_NAMESPACES.includes(uri))) return;
    const id = Object.values(tag.attributes).find(({ local, uri }) =>
      local === "id" && OFFICE_RELATIONSHIP_NAMESPACES.includes(uri)
    );
    if (id) ids.push(id.value);
  });
  return ids;
}

/** The presentation's internal slide relationships: id to part path, in lower
 * case, since part names compare without case. */
function slideRelationshipTargets(relsXml: string): Map<string, string> {
  const targets = new Map<string, string>();
  walkXmlElements(relsXml, (tag, ancestors) => {
    const path = [...ancestors.slice(0, 2), tag];
    const names = ["Relationships", "Relationship"];
    if (path.length !== names.length) return;
    if (!path.every(({ local, uri }, i) => local === names[i] && uri === PACKAGE_RELATIONSHIPS_NAMESPACE)) return;
    const { Id: id, Type: type, Target: target, TargetMode: mode } = tag.attributes;
    if (!id || !target || (mode && mode.value !== "Internal")) return;
    if (OFFICE_RELATIONSHIP_NAMESPACES.some((namespace) => type?.value === `${namespace}/slide`)) {
      targets.set(id.value, resolveRelatedPartPath("ppt/presentation.xml", target.value).toLowerCase());
    }
  });
  return targets;
}

/** Slide parts in the order the deck shows them: the `<p:sldIdLst>` of
 * ppt/presentation.xml, each id resolved through its relationship, then any
 * slide part the list leaves out, in file number order. Without a readable list
 * and relationships this is the file number order alone. */
async function orderedSlideFiles(zip: JSZip): Promise<string[]> {
  const slideFiles = Object.keys(zip.files)
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
    .toSorted((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const ordered = new Set<string>();
  try {
    const presentation = await zip.file("ppt/presentation.xml")?.async("string") ?? "";
    const relsXml = await zip.file("ppt/_rels/presentation.xml.rels")?.async("string") ?? "";
    if (presentation.length + relsXml.length > MAX_SLIDE_ORDER_CHARS) return slideFiles;
    const targets = slideRelationshipTargets(relsXml);
    // The zip entry needs its own spelling.
    const entries = new Map(slideFiles.map((name) => [name.toLowerCase(), name]));
    for (const id of new Set(slideRelationshipIds(presentation))) {
      const name = entries.get(targets.get(id) ?? "");
      if (name) ordered.add(name);
    }
  } catch {
    return slideFiles;
  }
  return [...ordered, ...slideFiles.filter((name) => !ordered.has(name))];
}

async function importPlaceholderParents(
  zip: JSZip,
  slideFile: string,
  cache: {
    readonly layouts: Map<string, readonly ImportPlaceholder[] | null>;
    readonly masters: Map<string, readonly ImportPlaceholder[] | null>;
  },
): Promise<{
  readonly layout: readonly ImportPlaceholder[];
  readonly master: readonly ImportPlaceholder[];
}> {
  let layoutPath: string | undefined;
  try {
    layoutPath = await relatedPartPath(zip, slideFile, "slideLayout");
  } catch {
    return { layout: [], master: [] };
  }
  if (!layoutPath) return { layout: [], master: [] };
  let layout = cache.layouts.get(layoutPath);
  if (layout === undefined) {
    try {
      const xml = await zip.file(layoutPath)?.async("string");
      layout = xml ? importPlaceholderShapes(xml) : null;
    } catch {
      layout = null;
    }
    cache.layouts.set(layoutPath, layout);
  }
  if (layout === null) return { layout: [], master: [] };

  let masterPath: string | undefined;
  try {
    masterPath = await relatedPartPath(zip, layoutPath, "slideMaster");
  } catch {
    return { layout, master: [] };
  }
  if (!masterPath) return { layout, master: [] };
  let master = cache.masters.get(masterPath);
  if (master === undefined) {
    try {
      const xml = await zip.file(masterPath)?.async("string");
      master = xml ? importPlaceholderShapes(xml) : null;
    } catch {
      master = null;
    }
    cache.masters.set(masterPath, master);
  }
  return { layout, master: master ?? [] };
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

  const slideFiles = await orderedSlideFiles(zip);

  const slides: DeckSlide[] = [];
  const images: PptxImportImage[] = [];
  const imageBudget = { remaining: MAX_IMPORT_IMAGES };
  const placeholderCache = {
    layouts: new Map<string, readonly ImportPlaceholder[] | null>(),
    masters: new Map<string, readonly ImportPlaceholder[] | null>(),
  };
  let textBlockCount = 0;
  for (let index = 0; index < slideFiles.length; index += 1) {
    const slideFile = slideFiles[index]!;
    const xml = await zip.file(slideFile)?.async("string");
    if (!xml) continue;
    const placeholderParents = xml.includes("<p:ph")
      ? await importPlaceholderParents(zip, slideFile, placeholderCache)
      : { layout: [], master: [] };
    const shapes = [...xml.matchAll(/<p:sp>([\s\S]*?)<\/p:sp>/g)];
    const blocks: DeckBlock[] = [];
    for (let s = 0; s < shapes.length; s += 1) {
      const shapeXml = shapes[s]![1] ?? "";
      const slidePlaceholder = importPlaceholder(shapeXml);
      const layoutPlaceholder = slidePlaceholder
        ? matchSlidePlaceholder(slidePlaceholder, placeholderParents.layout)
        : undefined;
      const masterPlaceholder = layoutPlaceholder
        ? matchMasterPlaceholder(layoutPlaceholder, placeholderParents.master)
        : undefined;
      const inheritedXfrm = slidePlaceholder && !importsOnlyWithOwnXfrm(slidePlaceholder.type)
        ? importPlaceholderXfrm(
          slidePlaceholder,
          layoutPlaceholder,
          masterPlaceholder,
          slideWidth,
          slideHeight,
        )
        : undefined;
      const block = importShapeBlock(
        shapeXml,
        `slide-${index + 1}-block-${s + 1}`,
        slideWidth,
        slideHeight,
        inheritedXfrm,
      );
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
  const slideFiles = await orderedSlideFiles(zip);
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

