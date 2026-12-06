/**
 * The agent docs (every tracked CLAUDE.md, AGENTS.md and the design ramp) name
 * paths, symbols and scripts that agents act on. This fails when a cited path
 * no longer exists in the tracked tree, a cited identifier is not declared
 * where the doc says it is, or a documented `bun run` names no script, so a
 * rename or a move cannot leave the docs pointing at nothing. Fix the doc in
 * the same commit as the code. The docs-site pages (every .mdx file under
 * docs-site/docs) get the path check plus the Product screenshot checks below;
 * their example symbols and package-local commands are not agent contracts.
 *
 * Screenshots: every Product screen page listed below must exist and reference
 * a public image with alt text. Every image must exist and stay below 300 KB;
 * PNG images must also have a PNG signature, an IHDR chunk and dimensions that
 * match their declared JSX width and height.
 *
 * A doc is read in scopes: a table cell, a list item, a paragraph, a fenced
 * line. Paths: words of inline code spans, relative link targets and `@file`
 * import lines, plus the words of fenced command lines (bun, bunx, cd). A word
 * is a path when it has a `/` and starts in a directory that exists next to the
 * doc or above it, or when it ends in a file extension; it resolves against the
 * doc's directory and each directory above it (area docs write paths relative
 * to their area). A bare file name must exist there, sit beside a file cited in
 * the same scope, or (in an area doc) name a file under the doc's directory.
 * Gitignored paths (CLAUDE.local.md, progress/) and absolute or home paths are
 * skipped. Docs-site page citations resolve only from the repository root;
 * bare names, ./ or ../ package subpaths, Markdown links, and JSX attributes
 * are not treated as path citations. Product screenshot JSX attributes are
 * checked separately below. Site routes are validated by the docs-site build.
 *
 * Symbols: a code span that is one camelCase or PascalCase (two humps or more)
 * identifier must be declared or exported in a file or directory cited in the
 * same scope; a SCREAMING_SNAKE one (often an env key) must appear there. When
 * its scope cites no file, it must appear in some source file. Write example
 * names in plain text or as `<name>`.
 *
 * Scripts: every `bun run <script>`, fenced or not, must name a script of the
 * package it runs in (see missingScripts).
 *
 * Diagram: the Repository map's package graph must draw every app and package
 * and every `file:` dependency between them (see packageGraphFacts).
 * Configuration: the reference names every setting read in backend/src/env.ts and every sandbox provider src/plugin.ts (direct reads, reads through a named constant, credentialEnv and templateEnv).
 * Badges: both public SVGs and both README PNGs keep the dimensions their docs pages give them.
 */
import { expect, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import { posix, resolve } from "node:path";
import { generateUseInUseAgentBadge } from "../docs-site/lib/use-in-useagent-badge";

const ROOT = resolve(import.meta.dir, "..");

/** Named on purpose although absent: things the docs forbid, and platform names. */
const ABSENT_ON_PURPOSE = new Set(["frontend/components/ui"]);
const NAMED_ON_PURPOSE = new Set(["forwardRef", "defaultProps", "AbortController"]);

function git(args: string[], stdin?: string): { code: number; out: string } {
  const run = Bun.spawnSync(["git", ...args], { cwd: ROOT, stdin: stdin === undefined ? "ignore" : Buffer.from(stdin) });
  return { code: run.exitCode, out: run.stdout.toString() };
}

const tracked = git(["ls-files", "-z"]).out.split("\0").filter(Boolean);
const files = new Set(tracked);
const dirs = new Set(tracked.flatMap((p) => p.split("/").slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join("/"))));
const exists = (p: string) => files.has(p) || dirs.has(p);

const DOCS = tracked.filter((p) => /(^|\/)(CLAUDE|AGENTS|DESIGN-RAMP)\.md$/.test(p) && !p.includes("/sources/"));
/** A docs-site page, by its path, so an unstaged page is still read as one. */
const isPage = (doc: string) => /^docs-site\/docs\/.+\.mdx$/.test(doc);
const PAGES = tracked.filter(isPage);
const EXTENSION = /\.(ts|tsx|js|mjs|cjs|json|md|mdx|yml|yaml|sh|css|sql|toml|txt|lock|tf|html|svg)$/;
const dirOf = (doc: string) => (posix.dirname(doc) === "." ? "" : posix.dirname(doc));
const read = (path: string) => readFileSync(resolve(ROOT, path), "utf8");

/** The doc's directory, then each directory above it, ending at the root (""). */
function bases(doc: string): string[] {
  const out: string[] = [];
  for (let dir = posix.dirname(doc); ; dir = posix.dirname(dir)) {
    out.push(dir === "." ? "" : dir);
    if (dir === ".") return out;
  }
}

const join = (base: string, rel: string) => posix.normalize(base ? `${base}/${rel}` : rel).replace(/\/$/, "");

interface Scope {
  readonly text: string;
  readonly fenced: boolean;
}

/** A doc split into table cells, list items, paragraphs and fenced lines. */
function scopesOf(markdown: string): Scope[] {
  const out: Scope[] = [];
  let fenced = false;
  let current: string[] = [];
  const flush = () => {
    if (current.length) out.push({ text: current.join("\n"), fenced: false });
    current = [];
  };
  for (const line of markdown.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) {
      flush();
      fenced = !fenced;
      continue;
    }
    if (fenced) {
      out.push({ text: line, fenced: true });
      continue;
    }
    const trimmed = line.trim();
    if (trimmed === "") flush();
    else if (trimmed.startsWith("|")) {
      flush();
      for (const cell of line.split(/(?<!\\)\|/)) out.push({ text: cell, fenced: false });
    } else if (/^(#|[-*] |\d+\. )/.test(trimmed)) {
      flush();
      current.push(line);
    } else current.push(line);
  }
  flush();
  return out;
}

const codeSpans = (text: string) => [...text.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]!.trim());

/** Fenced lines that run a command: their words are checked as paths. */
function commandWords(line: string): string[] {
  const words = line.trim().split(/\s+/);
  while (words.length && /^[A-Z_][A-Z0-9_]*=/.test(words[0]!)) words.shift();
  return /^(bun|bunx|cd)$/.test(words[0] ?? "") ? words : [];
}

/** A word as a path: `bare` when it is a file name alone. */
function pathOf(token: string): { path: string; bare: boolean } | null {
  const t = token.replace(/:\d+(-\d+)?$/, "");
  if (/[\s<>{}$=|'",\\]/.test(t) || t.includes("://") || /^[@~/-]/.test(t) || /^(node|bun):/.test(t)) return null;
  if (t.split("/").some((segment) => /[()]/.test(segment) && !/^\([^()]+\)$/.test(segment))) return null;
  const glob = t.indexOf("*");
  const path = (glob === -1 ? t : t.slice(0, glob).replace(/\/?[^/]*$/, "")).replace(/\/+$/, "");
  if (!path) return null;
  if (path.includes("/") || t.endsWith("/")) return { path, bare: false };
  return /^[\w@+-][\w.@+-]*$/.test(path) && EXTENSION.test(path) ? { path, bare: true } : null;
}

/** Where a cited word resolves in the tree, or null. */
function resolveCited(doc: string, word: string, siblings: readonly string[]): string | null {
  const cited = pathOf(word);
  if (!cited) return null;
  const searchBases = isPage(doc) ? [""] : bases(doc);
  const hit = searchBases.map((b) => join(b, cited.path)).find((p) => !p.startsWith("..") && (exists(p) || ABSENT_ON_PURPOSE.has(p)));
  if (hit) return hit;
  if (!cited.bare) return null;
  const sibling = siblings.map((s) => join(posix.dirname(s), cited.path)).find((p) => files.has(p));
  if (sibling) return sibling;
  const dir = dirOf(doc);
  return dir === "" ? null : (tracked.find((p) => p.startsWith(`${dir}/`) && posix.basename(p) === cited.path) ?? null);
}

/** Is this word a path citation that must resolve? */
function mustResolve(doc: string, word: string): boolean {
  const cited = pathOf(word);
  if (!cited) return false;
  if (isPage(doc)) {
    if (cited.bare || word.startsWith("./") || word.startsWith("../")) return false;
    return EXTENSION.test(cited.path) || exists(cited.path.split("/")[0]!);
  }
  if (cited.bare || EXTENSION.test(cited.path)) return true;
  return bases(doc).some((b) => exists(join(b, cited.path.split("/")[0]!)));
}

/** Paths a tracked .gitignore ignores (local excludes do not count, so a
 *  machine's own exclude file cannot hide a broken citation). */
function ignored(paths: string[]): Set<string> {
  if (paths.length === 0) return new Set();
  const out = git(["check-ignore", "--no-index", "--verbose", "--stdin"], `${paths.join("\n")}\n`).out;
  return new Set(
    out
      .split("\n")
      .map((line) => /^([^:]*):\d+:[^\t]*\t(.*)$/.exec(line))
      .filter((m): m is RegExpExecArray => m !== null && files.has(m[1]!) && m[1]!.endsWith(".gitignore"))
      .map((m) => m[2]!),
  );
}

const scopeWords = (scope: Scope) =>
  scope.fenced ? commandWords(scope.text) : codeSpans(scope.text).flatMap((s) => s.split(/\s+/));

/** The tracked files and directories a scope's words resolve to. */
function scopeTargets(doc: string, scope: Scope): string[] {
  const words = scopeWords(scope);
  const qualified = words.map((w) => resolveCited(doc, w, [])).filter((p): p is string => p !== null);
  return [...new Set([...qualified, ...words.map((w) => resolveCited(doc, w, qualified)).filter((p): p is string => p !== null)])];
}

interface MissingPath {
  readonly doc: string;
  readonly token: string;
  readonly candidates: string[];
}

/** Missing path citations in one document, before gitignore filtering. */
function missingPathsInDoc(doc: string, markdown: string): MissingPath[] {
  const misses: MissingPath[] = [];
  if (!isPage(doc)) {
    const dir = dirOf(doc);
    const links = [...markdown.replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[ \t]*$/gm, "").matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]!);
    const imports = [...markdown.matchAll(/^@(\S+)\s*$/gm)].map((m) => m[1]!);
    for (const target of [...links, ...imports]) {
      const rel = target.split("#")[0]!;
      if (!rel || /^[a-z]+:/i.test(rel)) continue;
      const path = join(dir, rel);
      if (!exists(path) && !ABSENT_ON_PURPOSE.has(path)) misses.push({ doc, token: target, candidates: [path] });
    }
  }
  for (const scope of scopesOf(markdown)) {
    const siblings = scopeTargets(doc, scope);
    for (const word of scopeWords(scope)) {
      if (!mustResolve(doc, word) || resolveCited(doc, word, siblings)) continue;
      const path = pathOf(word)!.path;
      const searchBases = isPage(doc) ? [""] : bases(doc);
      misses.push({ doc, token: word, candidates: searchBases.map((b) => join(b, path)).filter((p) => !p.startsWith("..")) });
    }
  }
  return misses;
}

function missingPaths(): string[] {
  const misses = [...DOCS, ...PAGES].flatMap((doc) => missingPathsInDoc(doc, read(doc)));
  const skip = ignored(misses.flatMap((m) => m.candidates));
  return [
    ...new Set(
      misses
        .filter((m) => !m.candidates.some((p) => skip.has(p)))
        .map((m) => `${m.doc}: \`${m.token}\` does not exist${pathOf(m.token)?.bare ? " here (qualify the path)" : ""}`),
    ),
  ];
}

function symbolOf(token: string): string | null {
  const t = token.replace(/\(\)$/, "");
  if (!/^[A-Za-z_$][\w$]*$/.test(t) || NAMED_ON_PURPOSE.has(t)) return null;
  const camel = /^[a-z_$][a-z0-9_$]*[A-Z]/.test(t);
  const pascal = /^[A-Z][a-z0-9]+[A-Z]/.test(t);
  const screaming = /^[A-Z][A-Z0-9]*_[A-Z0-9_]+$/.test(t);
  return camel || pascal || screaming ? t : null;
}

const sourceText = (path: string): string =>
  files.has(path) ? read(path) : tracked.filter((p) => p.startsWith(`${path}/`) && !/\.(md|mdx|txt)$/.test(p)).map(read).join("\n");

const isScreaming = (symbol: string) => /^[A-Z][A-Z0-9]*_[A-Z0-9_]+$/.test(symbol);
const mentions = (text: string, symbol: string) => new RegExp(`(?<![\\w$])${symbol}(?![\\w$])`).test(text);

/** A declaration or export of `symbol`, not a mention in a comment or string. */
function declares(text: string, symbol: string): boolean {
  const s = symbol.replace(/\$/g, "\\$");
  return new RegExp(
    `\\b(?:function\\*?|const|let|var|class|interface|type|enum)\\s+${s}(?![\\w$])|\\bexport\\s*(?:type\\s*)?\\{[^}]*(?<![\\w$])${s}(?![\\w$])[^}]*\\}|^\\s*(?:async\\s+)?${s}\\s*\\(`,
    "m",
  ).test(text);
}

function missingSymbols(): string[] {
  const misses: string[] = [];
  const anywhere = new Map<string, Set<string>>();
  for (const doc of DOCS) {
    for (const scope of scopesOf(read(doc))) {
      if (scope.fenced) continue;
      const symbols = codeSpans(scope.text).map(symbolOf).filter((x): x is string => x !== null);
      if (symbols.length === 0) continue;
      const targets = scopeTargets(doc, scope).filter((t) => !t.endsWith(".md"));
      for (const symbol of symbols) {
        if (targets.length === 0) anywhere.set(symbol, (anywhere.get(symbol) ?? new Set()).add(doc));
        else if (!targets.some((t) => (isScreaming(symbol) ? mentions : declares)(sourceText(t), symbol)))
          misses.push(`${doc}: \`${symbol}\` is not ${isScreaming(symbol) ? "in" : "declared in"} ${targets.join(", ")}`);
      }
    }
  }
  if (anywhere.size > 0) {
    const args = [...anywhere.keys()].flatMap((symbol) => ["-e", symbol]);
    const run = git(["grep", "-h", "-o", "-w", "-F", "-I", ...args, "--", ".", ":(exclude)*.md", ":(exclude)*.mdx", ":(exclude)*.txt"]);
    if (run.code > 1) throw new Error("git grep failed");
    const found = new Set(run.out.split("\n"));
    for (const [symbol, docs] of anywhere)
      if (!found.has(symbol)) misses.push(`${[...docs].join(", ")}: \`${symbol}\` appears in no source file`);
  }
  return [...new Set(misses)];
}

/** `bun run <script>` must name a script of the package it runs in: the
 *  directory of the last `cd <dir>` before it (on its line, or earlier in its
 *  fenced block; a `<placeholder>` means every directory there), else the root
 *  package when the text says "root" just before it, else the nearest
 *  package.json at or above the doc, else every package directly below the doc.
 *  Flags after `bun run` are skipped. A `bun run <file>` names a file instead. */
function missingScripts(): string[] {
  const scriptsOf = (dir: string): Set<string> | null => {
    const manifest = dir ? `${dir}/package.json` : "package.json";
    if (!files.has(manifest)) return null;
    const pkg = JSON.parse(read(manifest)) as { scripts?: Record<string, string> };
    return new Set(Object.keys(pkg.scripts ?? {}));
  };
  const childDirs = (dir: string) =>
    [...dirs].filter((d) => posix.dirname(d) === (dir || ".") && files.has(`${d}/package.json`));
  const misses: string[] = [];
  for (const doc of DOCS) {
    const dir = dirOf(doc);
    let fenced = false;
    let cdDir: string | undefined;
    for (const line of read(doc).split("\n")) {
      if (/^\s*(```|~~~)/.test(line)) {
        fenced = !fenced;
        cdDir = undefined;
        continue;
      }
      if (!fenced) cdDir = undefined;
      for (const m of line.matchAll(/\bcd\s+([^\s&;`]+)|\bbun run (?:--cwd\s+(\S+)\s+)?(?:--?[a-z][\w-]*\s+)*([\w:./-]+)/g)) {
        if (m[1]) {
          cdDir = m[1];
          continue;
        }
        const [, , cwd, raw] = m;
        const script = raw!.replace(/[:.]+$/, "");
        const at = cwd ?? cdDir;
        const saysRoot = /\broot\s+`?$/i.test(line.slice(0, m.index));
        if (script.includes("/") || EXTENSION.test(script)) {
          const base = at ? join(dir, at) : dir;
          if (!exists(join(base, script)) && !exists(join(at ?? "", script))) misses.push(`${doc}: \`bun run ${script}\` names no file`);
          continue;
        }
        let candidates: string[];
        if (at && /<[^>]+>/.test(at)) {
          const parent = at.replace(/\/?<[^>]+>.*$/, "");
          candidates = childDirs(exists(parent) ? parent : join(dir, parent));
        } else if (at) {
          candidates = [exists(at) ? at : join(dir, at)];
        } else if (saysRoot) {
          candidates = [""];
        } else {
          const nearest = bases(doc).find((b) => scriptsOf(b) !== null);
          candidates = nearest !== undefined && scriptsOf(nearest)!.has(script) ? [nearest] : childDirs(dir);
        }
        const ok = candidates.length > 0 && candidates.every((c) => scriptsOf(c)?.has(script) ?? false);
        if (!ok) misses.push(`${doc}: \`bun run ${script}\` is not a script in ${candidates.join(", ") || "any package.json"}`);
      }
    }
  }
  return [...new Set(misses)];
}

test("the agent docs are found", () => {
  expect(DOCS).toContain("AGENTS.md");
  expect(DOCS).toContain("CLAUDE.md");
  expect(PAGES.length).toBeGreaterThan(0);
  expect(PAGES).toContain("docs-site/docs/getting-started/repository-map.mdx");
});

test("the checks catch what they promise", () => {
  expect(declares("export function settleRunTx() {}", "settleRunTx")).toBe(true);
  expect(declares('export { envSwitch } from "./env-values";', "envSwitch")).toBe(true);
  expect(declares("// settleRunTx used to live here", "settleRunTx")).toBe(false);
  expect(commandWords("TEST_DATABASE_URL=x bun test test/a.test.ts")).toEqual(["bun", "test", "test/a.test.ts"]);
  expect(scopesOf("| a `x` | b `y` |").map((s) => s.text.trim())).toEqual(["", "a `x`", "b `y`", ""]);
  expect(pathOf("frontend/app/(workspace)/agent/new/page.tsx")?.path).toBe("frontend/app/(workspace)/agent/new/page.tsx");
  expect(pathOf("foo()")).toBeNull();
  expect(pathOf("backend/src/run(x).ts")).toBeNull();

  const page = "docs-site/docs/getting-started/repository-map.mdx";
  expect(missingPathsInDoc(page, "`backend/src/nope.ts`")).toEqual([{ doc: page, token: "backend/src/nope.ts", candidates: ["backend/src/nope.ts"] }]);
  expect(missingPathsInDoc(page, "`backend/not-real`").map((m) => m.token)).toEqual(["backend/not-real"]);
  expect(missingPathsInDoc(page, "`backend/src/gateway.ts`")).toEqual([]);
  expect(missingPathsInDoc(page, "`runs/routes.ts`").map((m) => m.token)).toEqual(["runs/routes.ts"]);
  expect(missingPathsInDoc(page, "`docs/api/index.mdx`").map((m) => m.token)).toEqual(["docs/api/index.mdx"]);
  expect(missingPathsInDoc(page, "[x](/product/artifacts)")).toEqual([]);
  expect(missingPathsInDoc("docs-site/docs/not-staged-yet.mdx", "[x](/product/artifacts)")).toEqual([]);
  expect(missingPathsInDoc(page, "`SKILL.md`, `./opencode`, `./missing.ts` and `../missing.ts`")).toEqual([]);
  expect(missingPathsInDoc("backend/AGENTS.md", "`src/gateway.ts`")).toEqual([]);
});

const ALL_CONTRIBUTOR_TYPES = new Set([
  "a11y",
  "audio",
  "blog",
  "bug",
  "business",
  "code",
  "content",
  "data",
  "design",
  "doc",
  "eventOrganizing",
  "example",
  "financial",
  "fundingFinding",
  "ideas",
  "infra",
  "maintenance",
  "mentoring",
  "platform",
  "plugin",
  "projectManagement",
  "promotion",
  "question",
  "research",
  "review",
  "security",
  "talk",
  "test",
  "tool",
  "translation",
  "tutorial",
  "userTesting",
  "video",
]);

interface AllContributor {
  readonly login: string;
  readonly name: string;
  readonly avatar_url: string;
  readonly profile: string;
  readonly contributions: string[];
}

const CONTRIBUTION_TITLES: Readonly<Record<string, string>> = {
  code: "Code",
  test: "Tests",
  doc: "Documentation",
  design: "Design",
  bug: "Bug reports",
  translation: "Translation",
  userTesting: "User Testing",
  maintenance: "Maintenance",
};

test("the all-contributors file and README wall stay in sync", () => {
  const configPath = resolve(ROOT, ".all-contributorsrc");
  const readmePath = resolve(ROOT, "README.md");
  if (!existsSync(configPath)) throw new Error("[all-contributors] required file is missing: .all-contributorsrc");
  if (!existsSync(readmePath)) throw new Error("[all-contributors] required file is missing: README.md");

  let config: { contributors?: AllContributor[]; imageSize?: number };
  try {
    config = JSON.parse(readFileSync(configPath, "utf8"));
  } catch (error) {
    throw new Error(`[all-contributors] .all-contributorsrc is not valid JSON: ${String(error)}`);
  }

  expect(Array.isArray(config.contributors)).toBe(true);
  expect(typeof config.imageSize).toBe("number");
  const contributors = config.contributors ?? [];
  const imageSize = config.imageSize!;
  expect(contributors.length).toBeGreaterThan(0);
  const logins = contributors.map((contributor) => contributor.login);
  expect(new Set(logins).size).toBe(logins.length);
  for (const contributor of contributors) {
    expect(typeof contributor.login).toBe("string");
    expect(contributor.login.length).toBeGreaterThan(0);
    expect(typeof contributor.name).toBe("string");
    expect(contributor.name.length).toBeGreaterThan(0);
    expect(typeof contributor.avatar_url).toBe("string");
    expect(contributor.avatar_url.length).toBeGreaterThan(0);
    expect(contributor.profile).toBe(`https://github.com/${contributor.login}`);
    expect(Array.isArray(contributor.contributions)).toBe(true);
    expect(contributor.contributions.length).toBeGreaterThan(0);
    expect(contributor.contributions.every((type) => ALL_CONTRIBUTOR_TYPES.has(type))).toBe(true);
  }

  const readme = readFileSync(readmePath, "utf8");
  const start = "<!-- ALL-CONTRIBUTORS-LIST:START - Do not remove or modify this section -->";
  const end = "<!-- ALL-CONTRIBUTORS-LIST:END -->";
  expect(readme.split(start).length - 1).toBe(1);
  expect(readme.split(end).length - 1).toBe(1);
  const startAt = readme.indexOf(start);
  const endAt = readme.indexOf(end, startAt);
  expect(startAt).toBeGreaterThanOrEqual(0);
  expect(endAt).toBeGreaterThan(startAt);
  const wall = readme.slice(startAt, endAt + end.length);
  const cells = [...wall.matchAll(/<td\b[\s\S]*?<\/td>/g)].map((match) => match[0]);
  expect(cells.length).toBe(contributors.length);

  contributors.forEach((contributor, index) => {
    const cell = cells[index]!;
    const linkedLogin = /<a href="https:\/\/github\.com\/([^/"?#]+)">/.exec(cell)?.[1];
    const image = /<img src="([^"]+)"[^>]*\balt="([^"]*)"/.exec(cell);
    const name = /<b>([^<]*)<\/b>/.exec(cell)?.[1];
    const nameEnd = cell.indexOf("</b>");
    const contributionTitles = [...cell.slice(nameEnd + 4).matchAll(/<a\b[^>]*\btitle="([^"]+)"/g)].map(
      (match) => match[1]!,
    );
    const expectedTitles = contributor.contributions.map((type) => {
      const title = CONTRIBUTION_TITLES[type];
      if (title === undefined) {
        throw new Error(`[all-contributors] no README title mapping for contribution type "${type}"`);
      }
      return title;
    });

    expect(linkedLogin).toBe(contributor.login);
    expect(image?.[1]).toBe(`${contributor.avatar_url}?s=${imageSize}`);
    expect(image?.[2]).toBe(contributor.name);
    expect(name).toBe(contributor.name);
    expect(contributionTitles).toEqual(expectedTitles);
  });
});

test("every path an agent doc or docs-site page cites exists", () => {
  const misses = missingPaths();
  if (misses.length) console.log(`[agent-docs] fix the doc or the path:\n${misses.join("\n")}`);
  expect(misses).toEqual([]);
});

test("the Built with UseAgent badge and page keep their public contract", () => {
  const badgePath = "docs-site/public/badges/built-with-useagent.svg";
  const pagePath = "docs-site/docs/getting-started/badge.mdx";
  const metaPath = "docs-site/docs/getting-started/meta.ts";
  const sourceMarkPath = "docs-site/public/useagent-mark.svg";
  const readmeImagePath = "docs-site/public/badges/badge-in-readme.png";
  const badgeFile = resolve(ROOT, badgePath);
  const pageFile = resolve(ROOT, pagePath);
  const metaFile = resolve(ROOT, metaPath);
  const sourceMarkFile = resolve(ROOT, sourceMarkPath);
  const readmeImageFile = resolve(ROOT, readmeImagePath);
  expect(existsSync(badgeFile)).toBe(true);
  const badge = readFileSync(badgeFile, "utf8");
  expect(statSync(badgeFile).size).toBeLessThan(5_000);
  expect(badge).toContain("<title>Built with UseAgent</title>");
  expect(badge).toContain('role="img"');
  expect(badge).toContain('aria-label="Built with UseAgent"');
  expect(existsSync(sourceMarkFile)).toBe(true);
  const sourceMark = readFileSync(sourceMarkFile, "utf8");
  const sourcePath = sourceMark.match(/<path d="([^"]+)"/)?.[1];
  expect(sourcePath).toBeTruthy();
  expect(badge).toContain(`d="${sourcePath}"`);
  expect(existsSync(pageFile)).toBe(true);
  const page = readFileSync(pageFile, "utf8");
  const badgeWidth = badge.match(/<svg[^>]* width="(\d+)"/)?.[1];
  const pageBadgeWidth = page.match(/<img\s+src="\/badges\/built-with-useagent\.svg"[\s\S]*?width="(\d+)"/)?.[1];
  expect(badgeWidth).toBe("145");
  expect(pageBadgeWidth).toBe(badgeWidth);
  expect(page).toContain("/badges/built-with-useagent.svg");
  expect(page).toContain("/badges/badge-in-readme.png");
  expect(existsSync(readmeImageFile)).toBe(true);
  const readmeImage = readFileSync(readmeImageFile);
  expect([...readmeImage.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
  const readmeImageTag = page.match(/<img\s+src="\/badges\/badge-in-readme\.png"[\s\S]*?\/>/)?.[0];
  expect(readmeImageTag).toBeTruthy();
  const pageReadmeWidth = readmeImageTag?.match(/\bwidth="(\d+)"/)?.[1];
  const pageReadmeHeight = readmeImageTag?.match(/\bheight="(\d+)"/)?.[1];
  expect(pageReadmeWidth).toBe(String(readmeImage.readUInt32BE(16)));
  expect(pageReadmeHeight).toBe(String(readmeImage.readUInt32BE(20)));
  expect(page).toContain("https://raw.githubusercontent.com/useagenthq/useagent/main/docs-site/public/badges/built-with-useagent.svg");
  expect(page).toContain("https://app.useagent.org/agent/new?prompt=");
  expect(existsSync(metaFile)).toBe(true);
  expect(readFileSync(metaFile, "utf8")).toContain('"badge"');
});

test("the Use in UseAgent badge and page keep their public contract", () => {
  const badgePath = "docs-site/public/badges/use-in-useagent.svg";
  const pagePath = "docs-site/docs/getting-started/use-in-useagent-badge.mdx";
  const sourceMarkPath = "docs-site/public/useagent-mark.svg";
  const badgeFile = resolve(ROOT, badgePath);
  const pageFile = resolve(ROOT, pagePath);
  const sourceMarkFile = resolve(ROOT, sourceMarkPath);
  expect(existsSync(badgeFile)).toBe(true);
  const badge = readFileSync(badgeFile, "utf8");
  expect(statSync(badgeFile).size).toBeLessThan(5_000);
  expect(badge).toContain("<title>Use in UseAgent</title>");
  expect(badge).toContain('role="img"');
  expect(badge).toContain('aria-label="Use in UseAgent"');
  expect(existsSync(sourceMarkFile)).toBe(true);
  const sourceMark = readFileSync(sourceMarkFile, "utf8");
  const sourcePath = sourceMark.match(/<path d="([^"]+)"/)?.[1];
  expect(sourcePath).toBeTruthy();
  expect(badge).toContain(`d="${sourcePath}"`);

  expect(existsSync(pageFile)).toBe(true);
  const page = readFileSync(pageFile, "utf8");
  const badgeWidth = badge.match(/<svg[^>]* width="(\d+)"/)?.[1];
  const pageBadgeWidth = page.match(
    /<img\s+src="\/badges\/use-in-useagent\.svg"[\s\S]*?width="(\d+)"/,
  )?.[1];
  expect(badgeWidth).toBe("127");
  expect(pageBadgeWidth).toBe(badgeWidth);
  expect(page).toContain("<UseInUseAgentBadge />");
  const readmeImageFile = resolve(ROOT, "docs-site/public/badges/use-in-useagent-in-readme.png");
  expect(existsSync(readmeImageFile)).toBe(true);
  const readmeImage = readFileSync(readmeImageFile);
  expect([...readmeImage.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
  const readmeImageTag = page.match(/<img\s+src="\/badges\/use-in-useagent-in-readme\.png"[\s\S]*?\/>/)?.[0];
  expect(readmeImageTag).toBeTruthy();
  expect(readmeImageTag?.match(/\bwidth="(\d+)"/)?.[1]).toBe(String(readmeImage.readUInt32BE(16)));
  expect(readmeImageTag?.match(/\bheight="(\d+)"/)?.[1]).toBe(String(readmeImage.readUInt32BE(20)));
  const meta = readFileSync(resolve(ROOT, "docs-site/docs/getting-started/meta.ts"), "utf8");
  expect(meta).toContain('"badge",\n    "use-in-useagent-badge"');

  const expectedMarkdown =
    "[![Use in UseAgent](https://raw.githubusercontent.com/useagenthq/useagent/main/docs-site/public/badges/use-in-useagent.svg)](https://app.useagent.org/use?skill=https%3A%2F%2Fgithub.com%2Fowner%2Frepo)";
  const pageMarkdown = page.match(/```markdown\n([^\n]+)\n```/)?.[1];
  expect(pageMarkdown).toBe(expectedMarkdown);
  const generated = generateUseInUseAgentBadge("https://github.com/owner/repo", "");
  expect(generated.ok).toBe(true);
  expect(generated.ok && generated.markdown).toBe(expectedMarkdown);
});

const PRODUCT_SCREEN_PAGES = [
  "artifacts",
  "automations",
  "bots",
  "dashboard",
  "knowledge-and-wiki",
  "learnings",
  "memory-hub",
  "review-and-apps",
  "secrets",
  "session-view",
  "settings",
  "skills-and-playbooks",
  "task-composer",
  "tasks",
  "themes-and-design",
].map((name) => `docs-site/docs/product/${name}.mdx`);

test("every Product screen page has a small public image with alt text", () => {
  let checked = 0;
  const problems: string[] = [];
  for (const page of PRODUCT_SCREEN_PAGES) {
    if (!PAGES.includes(page)) problems.push(`${page} must exist in the tracked Product pages`);
  }
  for (const page of PAGES.filter((path) => path.startsWith("docs-site/docs/product/"))) {
    const tags = [...read(page).matchAll(/<img\b[\s\S]*?\/>/g)].map((match) => match[0]);
    const publicImages = tags
      .map((tag) => ({
        src: /\bsrc="([^"]+)"/.exec(tag)?.[1] ?? "",
        alt: /\balt="([^"]*)"/.exec(tag)?.[1] ?? "",
        width: /\bwidth="(\d+)"/.exec(tag)?.[1] ?? "",
        height: /\bheight="(\d+)"/.exec(tag)?.[1] ?? "",
      }))
      .filter((image) => image.src.startsWith("/"));

    if (PRODUCT_SCREEN_PAGES.includes(page)) {
      if (publicImages.length === 0) problems.push(`${page} must reference a public screenshot`);
      for (const image of publicImages) {
        if (image.alt.trim().length === 0) problems.push(`${page} image alt text must not be empty`);
      }
    }

    for (const image of publicImages) {
      const relative = `docs-site/public${image.src.split(/[?#]/, 1)[0]}`;
      const absolute = resolve(ROOT, relative);
      const present = existsSync(absolute);
      if (!present) problems.push(`${page} references missing ${relative}`);
      if (present) {
        const bytes = statSync(absolute).size;
        if (bytes > 300 * 1024) problems.push(`${relative} is ${bytes} bytes, above 300 KB`);
        if (image.src.split(/[?#]/, 1)[0].endsWith(".png")) {
          const png = readFileSync(absolute);
          const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
          if (png.length < 24 || !png.subarray(0, 8).equals(signature)) {
            problems.push(`${relative} does not have the PNG signature`);
          } else if (png.subarray(12, 16).toString("ascii") !== "IHDR") {
            problems.push(`${relative} does not start with a PNG IHDR chunk`);
          } else {
            const pngWidth = png.readUInt32BE(16);
            const pngHeight = png.readUInt32BE(20);
            const declaredWidth = Number(image.width);
            const declaredHeight = Number(image.height);
            if (!image.width || !image.height) {
              problems.push(`${page} image must declare numeric width and height`);
            } else if (pngWidth !== declaredWidth || pngHeight !== declaredHeight) {
              problems.push(
                `${page} declares ${declaredWidth}x${declaredHeight} for ${relative}, but its PNG IHDR is ${pngWidth}x${pngHeight}`,
              );
            }
          }
        }
      }
      checked += 1;
    }
  }
  expect(checked).toBeGreaterThan(0);
  if (problems.length) console.log(`[agent-docs] fix Product screenshots:\n${problems.join("\n")}`);
  expect(problems).toEqual([]);
});

test("every symbol an agent doc cites is declared where it says", () => {
  const misses = missingSymbols();
  if (misses.length) console.log(`[agent-docs] fix the doc or the symbol:\n${misses.join("\n")}`);
  expect(misses).toEqual([]);
});

test("every `bun run` an agent doc names is a script of its package", () => {
  const misses = missingScripts();
  if (misses.length) console.log(`[agent-docs] fix the command or the script:\n${misses.join("\n")}`);
  expect(misses).toEqual([]);
});

/** Environment names read by the backend config file and sandbox plugins. */
function configurationNames(): { envNames: string[]; pluginNames: string[]; plugins: string[] } {
  const envPath = "backend/src/env.ts";
  expect(files.has(envPath)).toBe(true);
  const envSource = read(envPath);
  const envNames = new Set<string>();
  for (const pattern of [
    /\bprocess\.env\.([A-Z][A-Z0-9_]*)/g,
    /\bsource\.([A-Z][A-Z0-9_]*)/g,
    /\benv\.([A-Z][A-Z0-9_]*)/g,
    /\bfleetInt\("([A-Z][A-Z0-9_]*)"/g,
  ]) {
    for (const match of envSource.matchAll(pattern)) envNames.add(match[1]!);
  }

  const plugins = tracked
    .filter((path) => /^packages\/sandbox-[^/]+\/src\/plugin\.ts$/.test(path))
    .sort();
  const pluginNames = new Set<string>();
  for (const path of plugins) {
    expect(files.has(path)).toBe(true);
    const source = read(path);
    for (const pattern of [
      /\b(?:credentialEnv|templateEnv):\s*"([A-Z][A-Z0-9_]*)"/g,
      /\b(?:env|process\.env)\.([A-Z][A-Z0-9_]*)/g,
    ]) {
      for (const match of source.matchAll(pattern)) pluginNames.add(match[1]!);
    }
    // Reads through a named constant: `const X_ENV = "NAME"` used as `env[X_ENV]`.
    const constants = new Map(
      [...source.matchAll(/\bconst ([A-Z][A-Z0-9_]*)\s*=\s*"([A-Z][A-Z0-9_]*)"/g)].map((m) => [m[1]!, m[2]!] as const),
    );
    for (const match of source.matchAll(/\benv\[([A-Z][A-Z0-9_]*)\]/g)) {
      const name = constants.get(match[1]!);
      if (name) pluginNames.add(name);
    }
  }
  return { envNames: [...envNames].sort(), pluginNames: [...pluginNames].sort(), plugins };
}

test("the configuration reference names every backend and sandbox plugin setting", () => {
  const pagePath = "docs-site/docs/getting-started/configuration.mdx";
  const page = read(pagePath);
  const found = configurationNames();
  expect(found.envNames.length).toBeGreaterThanOrEqual(50);
  expect(found.plugins.length).toBeGreaterThanOrEqual(4);
  expect(found.pluginNames.length).toBeGreaterThanOrEqual(15);
  const names = [...new Set([...found.envNames, ...found.pluginNames])].sort();
  console.log(`[agent-docs] configuration settings (${names.length}): ${names.join(", ")}`);
  for (const name of names) expect(page).toContain(`\`${name}\``);
});

/** Slack settings a backend source file reads: `process.env.SLACK_X`,
 *  `process.env["SLACK_X"]`, or a `"SLACK_X"` first argument to an env helper. */
function slackSettingNames(source: string): string[] {
  const code = source.replace(
    /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g,
    (_match, literal: string | undefined) => literal ?? "",
  );
  const names = new Set<string>();
  for (const pattern of [
    /\bprocess\.env\.(SLACK_[A-Z0-9_]+)/g,
    /\bprocess\.env\[\s*["'`](SLACK_[A-Z0-9_]+)["'`]\s*\]/g,
    /\b[A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*\s*\(\s*["'`](SLACK_[A-Z0-9_]+)["'`]/g,
  ]) {
    for (const match of code.matchAll(pattern)) names.add(match[1]!);
  }
  return [...names];
}

test("the Slack channel page names every Slack setting read by backend source", () => {
  expect(
    slackSettingNames(`
      // process.env.SLACK_LINE_COMMENT
      /* helper("SLACK_BLOCK_COMMENT") */
      const unrelated = "SLACK_UNRELATED_LITERAL";
      process.env.SLACK_DOT_READ;
      process.env["SLACK_BRACKET_READ"];
      setting("SLACK_HELPER_READ");
    `),
  ).toEqual(["SLACK_DOT_READ", "SLACK_BRACKET_READ", "SLACK_HELPER_READ"]);

  const pagePath = "docs-site/docs/channels/slack.mdx";
  expect(files.has(pagePath)).toBe(true);
  const sourcePaths = tracked
    .filter((path) => /^backend\/src\/.+\.ts$/.test(path) && !/\.(?:test|spec)\.ts$/.test(path))
    .sort();
  expect(sourcePaths).toContain("backend/src/integrations/slack-native-backend.ts");
  expect(sourcePaths).toContain("backend/src/slack/socket-mode.ts");

  const names = new Set<string>();
  for (const path of sourcePaths) {
    expect(files.has(path)).toBe(true);
    for (const name of slackSettingNames(read(path))) names.add(name);
  }
  expect(names.has("SLACK_SIGNING_SECRET")).toBe(true);
  expect(names.has("SLACK_APP_TOKEN")).toBe(true);
  const page = read(pagePath);
  const missing = [...names].sort().filter((name) => !page.includes(`\`${name}\``));
  expect(missing).toEqual([]);
});

/** The package graph on the Repository map page draws one box per app and
 *  package (`data-node`) and one arrow per `file:` dependency (`data-edge`),
 *  so adding a package or a local dependency without redrawing it fails here. */
function packageGraphFacts(): { nodes: string[]; edges: string[] } {
  const owners = ["frontend", "backend", ...tracked.filter((p) => /^packages\/[^/]+\/package\.json$/.test(p)).map((p) => p.split("/")[1]!)];
  const edges = owners.flatMap((owner) => {
    const manifest = JSON.parse(read(owner === "frontend" || owner === "backend" ? `${owner}/package.json` : `packages/${owner}/package.json`));
    const specs = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"].flatMap((k) => Object.values((manifest[k] ?? {}) as Record<string, string>));
    return specs.filter((v) => v.startsWith("file:")).map((v) => `${owner}->${posix.basename(posix.normalize(v.slice(5)))}`);
  });
  return { nodes: owners.sort(), edges: [...new Set(edges)].sort() };
}

test("the package dependency diagram shows every package and file: dependency", () => {
  const svgPath = "docs-site/public/diagrams/package-dependency-graph.svg";
  expect(files.has(svgPath)).toBe(true);
  const svg = read(svgPath);
  const drawn = (attr: string) => [...new Set([...svg.matchAll(new RegExp(`${attr}="([^"]+)"`, "g"))].map((m) => m[1]!))].sort();
  const facts = packageGraphFacts();
  expect(facts.nodes.length).toBeGreaterThanOrEqual(15);
  expect(facts.edges.length).toBeGreaterThan(0);
  expect(drawn("data-node")).toEqual(facts.nodes);
  expect(drawn("data-edge")).toEqual(facts.edges);
});
