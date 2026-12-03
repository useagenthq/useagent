// DOCX rendering and text import.

import {
  AlignmentType,
  Document,
  ExternalHyperlink,
  HeadingLevel,
  LevelFormat,
  Packer,
  Paragraph,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
} from "docx";
import mammoth from "mammoth";
import {
  type ArtifactWorkpieceState as WorkpieceState,
  type DocumentTheme,
} from "@useagent/artifact-workspace";
import { assertBoundedOfficeOutput, loadBoundedOfficeZip, textForState } from "./shared";

function splitMarkdownParagraphs(text: string): Paragraph[] {
  return text.replace(/\r\n?/g, "\n").split(/\n{2,}/).flatMap((block) => {
    const trimmed = block.trim();
    if (!trimmed) return [];
    const heading = /^(#{1,3})\s+(.+)$/.exec(trimmed);
    if (heading) {
      const marker = heading[1] ?? "";
      const text = heading[2] ?? "";
      const level = marker.length === 1
        ? HeadingLevel.HEADING_1
        : marker.length === 2
        ? HeadingLevel.HEADING_2
        : HeadingLevel.HEADING_3;
      return [new Paragraph({ text, heading: level })];
    }
    return [new Paragraph({
      children: trimmed.split("\n").map((line, index) =>
        new TextRun({ text: line, break: index === 0 ? undefined : 1 })
      ),
    })];
  });
}

const ORDERED_LIST_REFERENCE = "useagent-ordered-list";
const INLINE_HTML_TAGS = new Set(["a", "b", "br", "em", "i", "span", "strong", "u"]);
const MAX_HTML_NESTING = 8;

interface HtmlElement {
  readonly type: "element";
  readonly tag: string;
  readonly attributes: Readonly<Record<string, string>>;
  readonly children: HtmlNode[];
}
interface HtmlText {
  readonly type: "text";
  readonly value: string;
}
type HtmlNode = HtmlElement | HtmlText;
interface InlineFormat {
  readonly bold?: boolean;
  readonly italics?: boolean;
  readonly underline?: boolean;
  /** Default run color (6-hex, no `#`) from the document theme role. */
  readonly color?: string;
}

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;|&#x0*27;/gi, "'")
    .replace(/&#(\d{1,7});/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]{1,6});/gi, (_, code) => String.fromCodePoint(Number.parseInt(code, 16)))
    .replace(/&amp;/g, "&");
}

function parseHtmlAttributes(source: string): Record<string, string> {
  const attributes: Record<string, string> = {};
  for (const match of source.matchAll(/([a-z][a-z0-9-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
    const name = match[1]?.toLowerCase();
    if (name) attributes[name] = decodeHtmlEntities(match[2] ?? match[3] ?? "");
  }
  return attributes;
}

/** Parse the deliberately small, pre-validated rich-HTML subset into a node
 * tree. The stored state has already passed `normalizeArtifactRichHtml`, so the
 * markup is well-formed and limited to the safe tag/attribute set. */
function parseHtmlSubset(html: string): HtmlNode[] {
  const root: HtmlElement = { type: "element", tag: "#root", attributes: {}, children: [] };
  const stack: HtmlElement[] = [root];
  const tokens = /<(\/?)([a-z0-9]+)([^>]*?)(\/?)>/gi;
  let cursor = 0;
  let match: RegExpExecArray | null;
  const pushText = (text: string) => {
    if (text) stack[stack.length - 1]?.children.push({ type: "text", value: text });
  };
  while ((match = tokens.exec(html))) {
    pushText(html.slice(cursor, match.index));
    cursor = tokens.lastIndex;
    const closing = match[1] === "/";
    const tag = (match[2] ?? "").toLowerCase();
    const selfClosing = match[4] === "/" || tag === "br";
    if (closing) {
      for (let index = stack.length - 1; index > 0; index -= 1) {
        if (stack[index]?.tag === tag) {
          stack.length = index;
          break;
        }
      }
      continue;
    }
    const element: HtmlElement = {
      type: "element",
      tag,
      attributes: parseHtmlAttributes(match[3] ?? ""),
      children: [],
    };
    stack[stack.length - 1]?.children.push(element);
    if (!selfClosing && stack.length < MAX_HTML_NESTING) stack.push(element);
  }
  pushText(html.slice(cursor));
  return root.children;
}

function inlineNodesToRuns(
  nodes: readonly HtmlNode[],
  format: InlineFormat = {},
): (TextRun | ExternalHyperlink)[] {
  const runs: (TextRun | ExternalHyperlink)[] = [];
  for (const node of nodes) {
    if (node.type === "text") {
      const text = decodeHtmlEntities(node.value).replace(/\s+/g, " ");
      if (text) {
        runs.push(new TextRun({
          text,
          bold: format.bold,
          italics: format.italics,
          underline: format.underline ? {} : undefined,
          color: format.color,
        }));
      }
      continue;
    }
    if (node.tag === "br") {
      runs.push(new TextRun({ text: "", break: 1 }));
      continue;
    }
    if (node.tag === "a") {
      const link = node.attributes.href;
      const children = inlineNodesToRuns(node.children, { ...format, underline: true })
        .filter((run): run is TextRun => run instanceof TextRun);
      if (link) {
        runs.push(new ExternalHyperlink({ children, link }));
      } else {
        runs.push(...children);
      }
      continue;
    }
    const nextFormat: InlineFormat = {
      bold: format.bold || node.tag === "strong" || node.tag === "b",
      italics: format.italics || node.tag === "em" || node.tag === "i",
      underline: format.underline || node.tag === "u",
      color: format.color,
    };
    runs.push(...inlineNodesToRuns(node.children, nextFormat));
  }
  return runs;
}

function listItemsToParagraphs(
  list: HtmlElement,
  ordered: boolean,
  level: number,
  color?: string,
): Paragraph[] {
  const paragraphs: Paragraph[] = [];
  for (const item of list.children) {
    if (item.type !== "element" || item.tag !== "li") continue;
    const nestedLists = item.children.filter(
      (child): child is HtmlElement =>
        child.type === "element" && (child.tag === "ul" || child.tag === "ol"),
    );
    const inline = item.children.filter((child) => !nestedLists.includes(child as HtmlElement));
    paragraphs.push(new Paragraph({
      children: inlineNodesToRuns(inline, { color }),
      ...(ordered
        ? { numbering: { reference: ORDERED_LIST_REFERENCE, level: Math.min(level, 2) } }
        : { bullet: { level: Math.min(level, 2) } }),
    }));
    for (const nested of nestedLists) {
      paragraphs.push(...listItemsToParagraphs(nested, nested.tag === "ol", level + 1, color));
    }
  }
  return paragraphs;
}

function tableRowsFrom(node: HtmlElement): HtmlElement[] {
  const rows: HtmlElement[] = [];
  for (const child of node.children) {
    if (child.type !== "element") continue;
    if (child.tag === "tr") rows.push(child);
    else if (child.tag === "thead" || child.tag === "tbody") rows.push(...tableRowsFrom(child));
  }
  return rows;
}

function tableToDocx(node: HtmlElement, color?: string): Table | null {
  const rows = tableRowsFrom(node)
    .map((row) =>
      row.children.filter(
        (cell): cell is HtmlElement =>
          cell.type === "element" && (cell.tag === "td" || cell.tag === "th"),
      )
    )
    .filter((cells) => cells.length > 0)
    .map((cells) =>
      new TableRow({
        children: cells.map((cell) => {
          const runs = inlineNodesToRuns(
            cell.children,
            cell.tag === "th" ? { bold: true, color } : { color },
          );
          const columnSpan = Number(cell.attributes.colspan);
          const rowSpan = Number(cell.attributes.rowspan);
          return new TableCell({
            children: [new Paragraph({ children: runs })],
            columnSpan: Number.isInteger(columnSpan) && columnSpan > 1 ? columnSpan : undefined,
            rowSpan: Number.isInteger(rowSpan) && rowSpan > 1 ? rowSpan : undefined,
          });
        }),
      })
    );
  return rows.length > 0
    ? new Table({ rows, width: { size: 100, type: WidthType.PERCENTAGE } })
    : null;
}

function headingLevelFor(tag: string) {
  return tag === "h1"
    ? HeadingLevel.HEADING_1
    : tag === "h2"
    ? HeadingLevel.HEADING_2
    : HeadingLevel.HEADING_3;
}

/** A hex color (with or without `#`, 3/4/6/8 digits) to the 6-digit RRGGBB docx
 * wants (no `#`), upper-cased, or undefined when it cannot be parsed. */
function docxColor(hex: string | undefined): string | undefined {
  const raw = (hex ?? "").replace(/^#/, "");
  const six = raw.length === 3
    ? [...raw].map((c) => c + c).join("")
    : raw.length === 4
    ? [...raw.slice(0, 3)].map((c) => c + c).join("")
    : raw.length >= 6
    ? raw.slice(0, 6)
    : "";
  return /^[0-9a-fA-F]{6}$/.test(six) ? six.toUpperCase() : undefined;
}

/** The solid page background color a document theme maps to in DOCX (gradients
 * export as their start color; an image background has no DOCX equivalent). */
function documentBackgroundColor(theme: DocumentTheme): string | undefined {
  const background = theme.background;
  if (background.type === "color") return docxColor(background.color);
  if (background.type === "gradient") return docxColor(background.from);
  return undefined;
}

/** Map the rich-HTML document companion into real DOCX structure (headings,
 * bold/italic/underline runs, ordered and bulleted lists, hyperlinks, tables)
 * so exporting an edited document to Word preserves its formatting instead of
 * flattening everything to plain text. When a document theme is supplied, heading
 * and body runs carry the theme's heading/body colors. */
function richHtmlToDocxChildren(html: string, theme?: DocumentTheme): (Paragraph | Table)[] {
  const headingColor = theme ? docxColor(theme.heading) : undefined;
  const bodyColor = theme ? docxColor(theme.body) : undefined;
  const nodes = parseHtmlSubset(html);
  const children: (Paragraph | Table)[] = [];
  let inlineBuffer: HtmlNode[] = [];
  const flushInline = () => {
    if (inlineBuffer.length === 0) return;
    const runs = inlineNodesToRuns(inlineBuffer, { color: bodyColor });
    inlineBuffer = [];
    if (runs.length > 0) children.push(new Paragraph({ children: runs }));
  };
  for (const node of nodes) {
    if (node.type === "text" || INLINE_HTML_TAGS.has(node.tag)) {
      inlineBuffer.push(node);
      continue;
    }
    flushInline();
    if (node.tag === "h1" || node.tag === "h2" || node.tag === "h3") {
      children.push(new Paragraph({
        heading: headingLevelFor(node.tag),
        children: inlineNodesToRuns(node.children, { color: headingColor }),
      }));
    } else if (node.tag === "ul" || node.tag === "ol") {
      children.push(...listItemsToParagraphs(node, node.tag === "ol", 0, bodyColor));
    } else if (node.tag === "table") {
      const table = tableToDocx(node, bodyColor);
      if (table) children.push(table);
    } else {
      // p, div, and any other block wrapper: render its content as a paragraph.
      children.push(new Paragraph({ children: inlineNodesToRuns(node.children, { color: bodyColor }) }));
    }
  }
  flushInline();
  return children;
}

export async function renderDocx(state: WorkpieceState): Promise<Uint8Array> {
  // A themed document maps the theme's heading/body colors onto its runs and a
  // solid page background where the docx lib supports one; a plain-text document
  // (and any other kind flattened to text) renders markdown paragraphs.
  const theme = "document" in state ? state.document.theme : undefined;
  const children = "document" in state
    ? richHtmlToDocxChildren(state.document.html, theme)
    : splitMarkdownParagraphs(textForState(state));
  const background = theme ? documentBackgroundColor(theme) : undefined;
  const doc = new Document({
    ...(background ? { background: { color: background } } : {}),
    numbering: {
      config: [{
        reference: ORDERED_LIST_REFERENCE,
        levels: [0, 1, 2].map((level) => ({
          level,
          format: LevelFormat.DECIMAL,
          text: `%${level + 1}.`,
          alignment: AlignmentType.LEFT,
        })),
      }],
    },
    sections: [{
      properties: {},
      children: children.length > 0 ? children : [new Paragraph("")],
    }],
  });
  return Packer.toBuffer(doc);
}

/** A hex color (`#rgb`/`#rrggbb`) to the 8-digit ARGB exceljs wants, or null. */

export async function extractDocxText(bytes: Uint8Array): Promise<string> {
  await loadBoundedOfficeZip(bytes);
  const result = await mammoth.extractRawText({ buffer: Buffer.from(bytes) });
  const text = result.value.trim();
  assertBoundedOfficeOutput({ text });
  return text;
}



