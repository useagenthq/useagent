import type { SkillSections } from "../db/schema";
import type { GithubRepositoryAccess } from "../github/auth";
import {
  DiscoveryError,
  discoverSkillFiles,
  type FetchedSkillFile,
  fetchSkillFileAtCommit,
  MAX_CANDIDATES,
  resolveRepoHeadSha,
} from "../github/discovery";
import { isSkillPath } from "../github/skill-path";
import { trimTrailingChars } from "../util/trim-trailing";
import type { SkillContent } from "./format";
import { importSkillFromSource, listImportedPaths } from "./import-repo";
import { findOutboundSends, type OutboundSummary } from "./outbound";

// ---------------------------------------------------------------------------
// Turn a repo's SKILL.md files into versioned org skills (import).
// The GitHub I/O lives in src/github/discovery.ts; this module parses the raw
// markdown into the portable SkillContent shape (frontmatter name/description +
// Overview/Procedure/Verify sections) and orchestrates scan + import over the
// source-keyed data access in import-repo.ts.
//
// Parsing is deterministic, so re-importing identical bytes yields identical
// content and the source-keyed upsert reports "unchanged". A SKILL.md written in
// our own Overview/Procedure/Verify convention round-trips exactly; any other
// markdown is preserved into the Overview section (the substrate has three
// sections, so non-canonical headings fold into Overview rather than being lost).
// ---------------------------------------------------------------------------

export interface SkillCandidate {
  path: string;
  name: string;
  description: string;
  sizeBytes: number;
  /** Tools requested by SKILL.md frontmatter; null when absent or invalid. */
  allowedTools: string[] | null;
  /** More than 50 distinct tools were listed. */
  allowedToolsTruncated: boolean;
  /** Regular files inside the skill folder, relative to that folder. */
  files: string[];
  /** The file list was capped or the repository tree listing was truncated. */
  filesTruncated: boolean;
  /** A skill with this repository identity and source_path exists in the org. */
  alreadyImported: boolean;
  /** Lines of SKILL.md that link or send data outside. See outbound.ts. */
  outbound: OutboundSummary;
}

export interface SkippedFile {
  path: string;
  sizeBytes: number;
  reason: "too_large";
}

export interface ScanResult {
  repo: string;
  sha: string;
  candidates: SkillCandidate[];
  /** SKILL.md files skipped for exceeding the size cap (surfaced, never silent). */
  skipped: SkippedFile[];
  /** The candidate set was cut off; the skill list may be incomplete. */
  truncated: boolean;
}

export interface ImportOutcome {
  path: string;
  action: "created" | "updated" | "unchanged" | "skipped";
  reason?: "not_found" | "too_large";
  skillId?: string;
  version?: number;
}

export interface ImportResult {
  repo: string;
  sha: string;
  results: ImportOutcome[];
}

/** Paths one import may name: as many as a scan lists, so any scan imports in
 *  one request. Each path is one GitHub read, so this also caps its files. */
const MAX_IMPORT_PATHS = MAX_CANDIDATES;
/** Total size of the files one import reads. Above GitHub's 100 MiB file
 *  limit, so one oversized file is still only skipped, and 1,000 files at the
 *  64 KiB skill cap (62.5 MiB) fit. */
const MAX_IMPORT_BYTES = 128 * 1024 * 1024;
/** Counted from when the request arrives: no GitHub read starts after it and
 *  nothing is written if one ends after it, so a refusal reaches the caller by
 *  240 s at worst (the 30 s head lookup or an 8 s read in flight), inside the
 *  backend's 255 s idle timeout. The largest real skill repository (542 files)
 *  fits at about 0.37 s per serial read. */
const IMPORT_DEADLINE_MS = 210_000;
/** The import's 3.5 minutes, counted the same way. The access check's GitHub
 *  reads (8 s each) and the 120 s clone end well inside it, so it stops only a
 *  scan whose files take minutes to check, and the refusal still reaches the
 *  caller inside the backend's 255 s idle timeout. */
const SCAN_DEADLINE_MS = IMPORT_DEADLINE_MS;

const FRONTMATTER_FENCE = "---";
const MAX_ALLOWED_TOOLS = 50;
const MAX_ALLOWED_TOOL_LENGTH = 200;
const MAX_SKILL_FILES = 20;
const ALLOWED_TOOLS_KEY_LINE = /^["']?allowed-tools["']?[ \t]*:/m;
const CANONICAL_SECTIONS = ["overview", "procedure", "verify"] as const;
type SectionKey = (typeof CANONICAL_SECTIONS)[number];

/** Split a scalar at top-level commas when present, otherwise at top-level
 * whitespace. Parenthesized tool patterns stay intact. */
function splitAllowedToolsScalar(raw: string): string[] {
  const value = raw.trim();
  if (!value) return [];

  let depth = 0;
  let hasTopLevelComma = false;
  for (const char of value) {
    if (char === "(") {
      depth++;
    } else if (char === ")" && depth > 0) {
      depth--;
    } else if (char === "," && depth === 0) {
      hasTopLevelComma = true;
    }
  }

  const parts: string[] = [];
  let start = 0;
  depth = 0;
  for (let index = 0; index < value.length; index++) {
    const char = value[index]!;
    if (char === "(") {
      depth++;
    } else if (char === ")" && depth > 0) {
      depth--;
    } else if (depth === 0 && (hasTopLevelComma ? char === "," : /\s/.test(char))) {
      parts.push(value.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(value.slice(start));
  return parts.map((part) => part.trim()).filter(Boolean);
}

function normalizeAllowedTools(values: string[]): {
  allowedTools: string[];
  allowedToolsTruncated: boolean;
} {
  // Deduplicate and count the full values; the length cap only shortens what is shown.
  const unique = [...new Set(values.map((value) => value.trim()).filter(Boolean))];
  return {
    allowedTools: unique
      .slice(0, MAX_ALLOWED_TOOLS)
      .map((tool) =>
        tool.length > MAX_ALLOWED_TOOL_LENGTH
          ? `${tool.slice(0, MAX_ALLOWED_TOOL_LENGTH - 3)}...`
          : tool,
      ),
    allowedToolsTruncated: unique.length > MAX_ALLOWED_TOOLS,
  };
}

function parseAllowedTools(frontmatterText: string): {
  allowedTools: string[] | null;
  allowedToolsTruncated: boolean;
} {
  // Parse only when a top-level line names the key; other frontmatter costs nothing extra.
  if (!ALLOWED_TOOLS_KEY_LINE.test(frontmatterText)) {
    return { allowedTools: null, allowedToolsTruncated: false };
  }

  try {
    const parsed = Bun.YAML.parse(frontmatterText) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { allowedTools: null, allowedToolsTruncated: false };
    }
    const record = parsed as Record<string, unknown>;
    if (!Object.hasOwn(record, "allowed-tools")) {
      return { allowedTools: null, allowedToolsTruncated: false };
    }
    const value = record["allowed-tools"];
    if (value === null) return { allowedTools: [], allowedToolsTruncated: false };
    if (typeof value === "string") return normalizeAllowedTools(splitAllowedToolsScalar(value));
    if (Array.isArray(value)) {
      return normalizeAllowedTools(value.filter((item): item is string => typeof item === "string"));
    }
  } catch {
    // Invalid YAML must not reject a candidate or alter legacy metadata parsing.
  }
  // Unsupported values fail closed as not parsed rather than guessing at YAML.
  return { allowedTools: null, allowedToolsTruncated: false };
}

/** Split leading YAML frontmatter (if any) from the markdown body, returning the
 *  parsed frontmatter keys we care about plus the remaining body. */
function splitFrontmatter(raw: string): {
  frontmatter: Record<string, string>;
  allowedTools: string[] | null;
  allowedToolsTruncated: boolean;
  body: string;
} {
  const lines = raw.split(/\r?\n/);
  if (lines[0]?.trim() !== FRONTMATTER_FENCE) {
    return { frontmatter: {}, allowedTools: null, allowedToolsTruncated: false, body: raw };
  }
  const closeIdx = lines.findIndex((l, i) => i > 0 && l.trim() === FRONTMATTER_FENCE);
  if (closeIdx === -1) {
    return { frontmatter: {}, allowedTools: null, allowedToolsTruncated: false, body: raw };
  }

  const frontmatter: Record<string, string> = {};
  const fmLines = lines.slice(1, closeIdx);
  for (let i = 0; i < fmLines.length; i++) {
    const line = fmLines[i]!;
    // Indented lines are block-scalar continuations consumed below, never keys.
    if (!line.trim() || /^\s/.test(line)) continue;
    const sep = line.indexOf(":");
    if (sep === -1) continue;
    const key = line.slice(0, sep).trim().toLowerCase();
    if (!key) continue;
    let value = line.slice(sep + 1).trim();
    const block = /^([>|])[+-]?$/.exec(value);
    if (block) {
      // YAML block scalar: gather the indented lines; fold (`>`) joins with
      // spaces, literal (`|`) keeps line breaks.
      const parts: string[] = [];
      while (i + 1 < fmLines.length && (!fmLines[i + 1]!.trim() || /^\s/.test(fmLines[i + 1]!))) {
        i++;
        const t = fmLines[i]!.trim();
        if (t) parts.push(t);
      }
      value = parts.join(block[1] === ">" ? " " : "\n");
    } else {
      value = value.replace(/^["']|["']$/g, "");
    }
    frontmatter[key] = value;
  }
  const { allowedTools, allowedToolsTruncated } = parseAllowedTools(fmLines.join("\n"));
  return {
    frontmatter,
    allowedTools,
    allowedToolsTruncated,
    body: lines.slice(closeIdx + 1).join("\n"),
  };
}

/** Classify a `## Heading` as one of the three canonical sections, or null. */
function classifyHeading(heading: string): SectionKey | null {
  const h = trimTrailingChars(heading.trim().toLowerCase(), ":.").trim();
  return (CANONICAL_SECTIONS as readonly string[]).includes(h) ? (h as SectionKey) : null;
}

/** Strip a leading list marker (-, *, +, or `N.` / `N)`) from a line. */
function stripListMarker(line: string): string {
  return line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "").trim();
}

/** Turn a block's lines into section items: one item per non-blank content line,
 *  list markers stripped. This is the inverse of formatSkillMarkdown's rendering,
 *  so canonical sections round-trip. */
function toItems(lines: string[]): string[] {
  return lines
    .map((l) => stripListMarker(l))
    .filter((l) => l.length > 0);
}

/** Drop a preamble's H1 title and a first line echoing the frontmatter
 *  description, so canonical docs don't duplicate that text into Overview. */
function trimPreamble(lines: string[], description: string): string[] {
  const arr = [...lines];
  while (arr.length && arr[0]!.trim() === "") arr.shift();
  if (arr.length && /^#\s+/.test(arr[0]!)) arr.shift();
  while (arr.length && arr[0]!.trim() === "") arr.shift();
  if (description && arr.length && arr[0]!.trim() === description.trim()) arr.shift();
  return arr;
}

interface Block {
  heading: string | null;
  lines: string[];
}

/** Return the capture from the historical /^##\s+(.+?)\s*$/ heading matcher. */
export function h2Heading(line: string): string | null {
  if (!line.startsWith("##")) return null;

  const rest = line.slice(2);
  if (!rest || rest[0]!.trim() !== "") return null;

  const core = rest.trim();
  if (core) {
    for (const char of core) {
      if (char === "\n" || char === "\r" || char === "\u2028" || char === "\u2029") return null;
    }
    return core;
  }

  // \s+ must consume at least one character before the capture. For an
  // all-whitespace suffix, the lazy capture is the last character that `.`
  // accepts while the remaining suffix is consumed by \s*.
  for (let k = rest.length - 1; k >= 1; k--) {
    const char = rest[k]!;
    if (char !== "\n" && char !== "\r" && char !== "\u2028" && char !== "\u2029") return char;
  }
  return null;
}

/** Split a markdown body into blocks at top-level (`## `) headings. Deeper
 *  headings (`### `+) and the H1 title stay as block content. */
function splitByH2(body: string): Block[] {
  const blocks: Block[] = [];
  let current: Block = { heading: null, lines: [] };
  for (const line of body.split(/\r?\n/)) {
    const heading = h2Heading(line);
    if (heading !== null) {
      blocks.push(current);
      current = { heading, lines: [] };
    } else {
      current.lines.push(line);
    }
  }
  blocks.push(current);
  return blocks;
}

/**
 * Parse a SKILL.md into the portable SkillContent shape. Frontmatter supplies
 * name/description (name falls back to `fallbackName` — the parent directory —
 * when absent); the body's canonical Overview/Procedure/Verify sections map
 * directly, and any preamble or non-canonical section folds into Overview so no
 * content is dropped. Deterministic: identical input yields identical output.
 */
function parseSkillDocument(raw: string, fallbackName: string): {
  content: SkillContent;
  allowedTools: string[] | null;
  allowedToolsTruncated: boolean;
} {
  const { frontmatter, allowedTools, allowedToolsTruncated, body } = splitFrontmatter(raw);
  const name = frontmatter.name?.trim() || fallbackName;
  const description = frontmatter.description?.trim() || "";

  const sections: SkillSections = { overview: [], procedure: [], verify: [] };
  for (const block of splitByH2(body)) {
    const key = block.heading ? classifyHeading(block.heading) : null;
    if (key) {
      sections[key].push(...toItems(block.lines));
    } else if (block.heading === null) {
      sections.overview.push(...toItems(trimPreamble(block.lines, description)));
    } else {
      // Non-canonical `## Heading`: keep the label + content in Overview.
      sections.overview.push(block.heading.trim(), ...toItems(block.lines));
    }
  }
  return { content: { name, description, sections }, allowedTools, allowedToolsTruncated };
}

export function parseSkillMarkdown(raw: string, fallbackName: string): SkillContent {
  return parseSkillDocument(raw, fallbackName).content;
}

/** Fallback skill name from a SKILL.md path: its parent directory (the skill
 *  folder in the .claude/skills/** / skills/** convention), or the repo name for
 *  a root-level SKILL.md. */
export function deriveFallbackName(path: string, repo: string): string {
  const parts = path.split("/");
  if (parts.length >= 2) return parts[parts.length - 2]!;
  return repo.split("/")[1] ?? repo;
}

export interface SkillFolderFiles {
  files: string[];
  filesTruncated: boolean;
}

interface SkillFolderGroup {
  files: string[];
  pathCount: number;
  seenPaths: Set<string>;
}

/** A run of folder segments in the tree of skill folders; `group` is set where one ends. */
interface SkillFolderNode {
  /** The segments from the parent node down to this one, joined by "/". */
  label: string;
  /** Child nodes by the first segment of their label. */
  children: Map<string, SkillFolderNode>;
  group: SkillFolderGroup | null;
}

const SLASH = 0x2f;

/** Add a skill folder to the tree, splitting a node where the folder leaves its label. */
function addSkillFolder(root: SkillFolderNode, folder: string, group: SkillFolderGroup): void {
  let node = root;
  // `start` is where the part of the folder below `node` begins.
  for (let start = 0; start < folder.length; ) {
    const segmentEnd = folder.indexOf("/", start);
    const segment = segmentEnd === -1 ? folder.slice(start) : folder.slice(start, segmentEnd);
    const child = node.children.get(segment);
    if (!child) {
      node.children.set(segment, { label: folder.slice(start), children: new Map(), group });
      return;
    }
    const shared = sharedSegmentsLength(child.label, folder, start);
    if (shared < child.label.length) {
      const rest = child.label.slice(shared + 1);
      const restEnd = rest.indexOf("/");
      const tail: SkillFolderNode = { label: rest, children: child.children, group: child.group };
      child.label = child.label.slice(0, shared);
      child.children = new Map([[restEnd === -1 ? rest : rest.slice(0, restEnd), tail]]);
      child.group = null;
    }
    node = child;
    start += shared + 1;
  }
  node.group = group;
}

/** How much of `label` the folder repeats from `start`, counted in whole segments. */
function sharedSegmentsLength(label: string, folder: string, start: number): number {
  let shared = 0;
  for (let i = 0; ; i++) {
    const labelEnded = i === label.length;
    const folderEnded = start + i === folder.length;
    const code = labelEnded ? SLASH : label.charCodeAt(i);
    if (code !== (folderEnded ? SLASH : folder.charCodeAt(start + i))) return shared;
    if (code === SLASH) {
      if (labelEnded || folderEnded) return i;
      shared = i;
    }
  }
}

/** Group a bounded repository tree by its nearest skill folder. Files
 * owned by a nested skill are excluded from every ancestor skill. */
export function indexSkillFolderFiles(
  skillPaths: readonly string[],
  treePaths: readonly string[],
  treeTruncated: boolean,
  skillBoundaryPaths: readonly string[] = [],
): Map<string, SkillFolderFiles> {
  const groups = new Map<string, SkillFolderGroup>();
  // Skill folders as a tree whose nodes hold runs of folder segments, split only where two
  // skill folders part, so it has at most two nodes per skill folder. A path's owner is the
  // deepest skill folder met walking down its own folders, which is linear in the path text.
  // Testing every ancestor prefix instead hashes each one, which held the event loop for
  // seconds on a deeply nested tree; a node per segment took over a gigabyte of memory for a
  // thousand deep folder chains.
  const root: SkillFolderNode = { label: "", children: new Map(), group: null };
  const allSkillPaths = [
    ...new Set([...treePaths.filter(isSkillPath), ...skillBoundaryPaths, ...skillPaths]),
  ];
  for (const skillPath of allSkillPaths) {
    const separator = skillPath.lastIndexOf("/");
    const folder = separator === -1 ? "" : skillPath.slice(0, separator);
    if (groups.has(folder)) continue;
    const group: SkillFolderGroup = { files: [], pathCount: 0, seenPaths: new Set() };
    groups.set(folder, group);
    addSkillFolder(root, folder, group);
  }

  const addPath = (path: string, force = false): void => {
    const folderEnd = path.lastIndexOf("/");
    let node = root;
    let group = root.group;
    let prefixLength = 0;
    for (let start = 0; start <= folderEnd; ) {
      const child = node.children.get(path.slice(start, path.indexOf("/", start)));
      if (!child) break;
      // The child's whole label must be among the path's folders, ending at one of its "/".
      const end = start + child.label.length;
      if (path.charCodeAt(end) !== SLASH || !path.startsWith(child.label, start)) break;
      node = child;
      start = end + 1;
      if (child.group) {
        group = child.group;
        prefixLength = start;
      }
    }
    if (!group) return;
    const relativePath = path.slice(prefixLength);
    const alreadySeen = group.seenPaths.has(relativePath);
    if (!alreadySeen) {
      group.seenPaths.add(relativePath);
      group.pathCount += 1;
    }
    if (group.files.includes(relativePath)) return;
    if (group.files.length < MAX_SKILL_FILES) {
      group.files.push(relativePath);
      group.files.sort((a, b) => a.localeCompare(b));
    } else if (force) {
      group.files[MAX_SKILL_FILES - 1] = relativePath;
      group.files.sort((a, b) => a.localeCompare(b));
    }
  };

  for (const path of treePaths) addPath(path);
  // A discovered skill may fall beyond the bounded tree index. Its own file
  // is nevertheless known and must always appear in its preview.
  for (const skillPath of skillPaths) addPath(skillPath, true);

  const indexed = new Map<string, SkillFolderFiles>();
  for (const skillPath of skillPaths) {
    const separator = skillPath.lastIndexOf("/");
    const folder = separator === -1 ? "" : skillPath.slice(0, separator);
    const group = groups.get(folder);
    indexed.set(skillPath, {
      files: group?.files ?? [skillPath.slice(separator + 1)],
      filesTruncated: treeTruncated || (group?.pathCount ?? 1) > MAX_SKILL_FILES,
    });
  }
  return indexed;
}

/** Build the scan response for one readable SKILL.md file. */
export function buildSkillCandidate(
  file: { path: string; text: string; sizeBytes: number },
  repo: string,
  importedPaths: ReadonlySet<string>,
  folderFiles: SkillFolderFiles = {
    files: [file.path.split("/").at(-1) ?? "SKILL.md"],
    filesTruncated: false,
  },
): SkillCandidate {
  const parsed = parseSkillDocument(file.text, deriveFallbackName(file.path, repo));
  return {
    path: file.path,
    name: parsed.content.name,
    description: parsed.content.description,
    sizeBytes: file.sizeBytes,
    allowedTools: parsed.allowedTools,
    allowedToolsTruncated: parsed.allowedToolsTruncated,
    ...folderFiles,
    alreadyImported: importedPaths.has(file.path),
    outbound: findOutboundSends(file.text),
  };
}

/** Scan a repo for importable SKILL.md files, marking which are already imported
 *  into this org. Throws DiscoveryError (mapped to a status by the route). The
 *  scan stops before its clone and between files once `signal` fires (throwing
 *  its reason) or the deadline counted from `startedAt` has passed; it writes
 *  nothing, so a stopped scan leaves nothing behind. */
export async function scanSkillCandidates(
  orgId: string,
  repo: string,
  sourceRepoId: number | null,
  access: GithubRepositoryAccess,
  signal?: AbortSignal,
  startedAt: number = Date.now(),
): Promise<ScanResult> {
  const deadline = startedAt + SCAN_DEADLINE_MS;
  const stopIfDone = (): void => {
    signal?.throwIfAborted();
    if (Date.now() > deadline) {
      throw new DiscoveryError(
        `Scanning ${repo} took longer than ${SCAN_DEADLINE_MS / 60_000} minutes, so it was stopped. Try again later.`,
        "too_large",
      );
    }
  };
  stopIfDone();
  const [discovered, importedPaths] = await Promise.all([
    discoverSkillFiles(repo, access),
    listImportedPaths(orgId, repo, sourceRepoId),
  ]);

  const candidates: SkillCandidate[] = [];
  const skipped: SkippedFile[] = [];
  const folderFilesBySkillPath = indexSkillFolderFiles(
    discovered.files.map((file) => file.path),
    discovered.treePaths,
    discovered.treeTruncated,
    discovered.skillBoundaryPaths,
  );
  for (const file of discovered.files) {
    if (file.text === null) {
      skipped.push({ path: file.path, sizeBytes: file.sizeBytes, reason: "too_large" });
      continue;
    }
    // Parsing and the outbound check run on the backend's one thread: a turn of the event loop
    // before each file keeps a repository of 1,000 large files from holding every other request.
    await new Promise<void>((resolve) => setImmediate(resolve));
    // That turn is also when a closed tab reaches the signal.
    stopIfDone();
    candidates.push(
      buildSkillCandidate(
        { ...file, text: file.text },
        repo,
        importedPaths,
        folderFilesBySkillPath.get(file.path),
      ),
    );
  }
  return {
    repo,
    sha: discovered.commitSha,
    candidates,
    skipped,
    truncated: discovered.truncated,
  };
}

/** Import the given SKILL.md paths from a repo at its current HEAD. Reads every
 *  path pinned to that commit first, within the path, byte and time caps, then
 *  parses and upserts each by source. A cap that trips imports nothing. The
 *  deadline counts from `startedAt`: the route passes when its request arrived. */
export async function importSkills(
  orgId: string,
  repo: string,
  sourceRepoId: number | null,
  paths: string[],
  access: GithubRepositoryAccess,
  startedAt: number = Date.now(),
): Promise<ImportResult> {
  const deadline = startedAt + IMPORT_DEADLINE_MS;
  const checkDeadline = (): void => {
    if (Date.now() > deadline) {
      throw new DiscoveryError(
        `Reading the selected skills from GitHub took longer than ${IMPORT_DEADLINE_MS / 60_000} minutes, so nothing was imported. Select fewer skills and try again.`,
        "too_large",
      );
    }
  };
  const uniquePaths = [...new Set(paths)];
  if (uniquePaths.length > MAX_IMPORT_PATHS) {
    throw new DiscoveryError(
      `Import at most ${MAX_IMPORT_PATHS} skills at a time (this request has ${uniquePaths.length}).`,
      "too_large",
    );
  }
  checkDeadline();
  const sha = await resolveRepoHeadSha(repo, access);
  const fetched: Array<{ path: string; file: FetchedSkillFile | null }> = [];
  let bytesRead = 0;
  for (const path of uniquePaths) {
    // No read starts after the deadline, and no write follows one that ended after it.
    checkDeadline();
    const file = await fetchSkillFileAtCommit(repo, path, sha, access);
    checkDeadline();
    bytesRead += file?.sizeBytes ?? 0;
    if (bytesRead > MAX_IMPORT_BYTES) {
      throw new DiscoveryError(
        `The selected skill files total more than ${MAX_IMPORT_BYTES / 1024 / 1024} MB, so nothing was imported. Select fewer skills and try again.`,
        "too_large",
      );
    }
    fetched.push({ path, file });
  }

  const results: ImportOutcome[] = [];
  for (const { path, file } of fetched) {
    if (file === null) {
      results.push({ path, action: "skipped", reason: "not_found" });
      continue;
    }
    if (file.text === null) {
      results.push({ path, action: "skipped", reason: "too_large" });
      continue;
    }
    const content = parseSkillMarkdown(file.text, deriveFallbackName(path, repo));
    const outcome = await importSkillFromSource({
      orgId,
      sourceRepo: repo,
      sourceRepoId,
      sourcePath: path,
      commitSha: sha,
      content,
    });
    results.push({ path, ...outcome });
  }
  return { repo, sha, results };
}
