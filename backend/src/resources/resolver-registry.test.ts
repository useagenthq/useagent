import { describe, expect, test } from "bun:test";
import { fill, medianTimes } from "../../test/scaling";
import { trimTrailingChars } from "../util/trim-trailing";
import { extractResourceReferences } from "./resolver-registry";
import type { ResourceReference } from "./types";

describe("extractResourceReferences", () => {
  test("trims trailing punctuation and keeps punctuation inside a reference", () => {
    expect(extractResourceReferences("see https://example.com/a).")).toEqual([
      { raw: "https://example.com/a", start: 4, end: 25 },
    ]);
    expect(extractResourceReferences("https://example.com/a?!")).toEqual([
      { raw: "https://example.com/a", start: 0, end: 21 },
    ]);
    expect(extractResourceReferences("https://example.com/a,b")).toEqual([
      { raw: "https://example.com/a,b", start: 0, end: 23 },
    ]);
  });

  test("handles a long punctuation run inside a reference in under 1000 ms", () => {
    const input = `https://example.com/${",".repeat(65_500)}x`;

    const startedAt = performance.now();
    const references = extractResourceReferences(input);
    const elapsed = performance.now() - startedAt;

    expect(references).toEqual([{ raw: input, start: 0, end: 65_521 }]);
    expect(elapsed).toBeLessThan(1000);
  });

  test("trims a long trailing punctuation run", () => {
    const input = `https://example.com/${",".repeat(65_500)}`;

    const references = extractResourceReferences(input);

    expect(references).toEqual([{ raw: "https://example.com/", start: 0, end: 20 }]);
  });

  test("handles long non-reference and trailing-dot inputs", () => {
    const commas = ",".repeat(65_500);
    const dottedUrl = `https://a${".".repeat(65_500)}`;

    const commaReferences = extractResourceReferences(commas);
    const dottedUrlReferences = extractResourceReferences(dottedUrl);

    expect(commaReferences).toEqual([]);
    expect(dottedUrlReferences).toEqual([{ raw: "https://a", start: 0, end: 9 }]);
  });
});

// The finder before it went linear, kept verbatim as the oracle for the one that replaced it. It
// checked every match against every reference kept so far: quadratic in the references in a text.
const HTTP_REFERENCE_RE = /https?:\/\/[^\s<>|"'`)\]}]+/giu;
const BARE_GITHUB_REFERENCE_RE = /(?<![\w.-])github\.com\/[^\s<>|"'`)\]}]+/giu;

function trimTrailingPunctuation(raw: string): string {
  return trimTrailingChars(raw, ".,;:!?");
}

function quadraticExtractResourceReferences(text: string): ResourceReference[] {
  const references: ResourceReference[] = [];
  for (const pattern of [HTTP_REFERENCE_RE, BARE_GITHUB_REFERENCE_RE]) {
    for (const match of text.matchAll(pattern)) {
      const start = match.index;
      if (start === undefined) continue;
      const raw = trimTrailingPunctuation(match[0]);
      const end = start + raw.length;
      if (references.some((reference) => start < reference.end && end > reference.start)) {
        continue;
      }
      references.push({ raw, start, end });
    }
  }
  return references.toSorted((left, right) => left.start - right.start);
}

/** mulberry32, seeded: every run checks the same inputs, so a failure reproduces. */
function seededPick(seed: number): <T>(items: readonly T[]) => T {
  let state = seed;
  const random = (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
  return (items) => items[Math.floor(random() * items.length)]!;
}

const COUNTS = Array.from({ length: 40 }, (_, count) => count);
const SCHEMES = ["https://", "http://", "HTTPS://", "hTtP://", ""];
const HOSTS = ["github.com/", "GitHub.com/", "www.github.com/", "api.github.com/", "x-github.com/", "example.com/", "docs.example.com:8080/", "[::1]:3000/", "例え.jp/"];
const PATHS = ["", "owner/repo", "owner/repo.git", "owner/repo/blob/main/SKILL.md", "wiki/Foo_(bar)", "search?q=a,b&page=2#top", "a/b,c", "é/😀", "github.com/a"];
const AFTER = ["", ".", ",", ";", ":", "!", "?", "?!", "...", ").", "),", " "];
const WORDS = ["see", "the docs", "run it", "github.com", "http"];
/** Markdown around one URL: links, autolinks, code fences, inline code, link references, lists, quotes. */
const LINES: ReadonlyArray<(url: string, word: string) => string> = [
  (url, word) => `See [${word}](${url})`,
  (url) => `<${url}>`,
  (url) => `\`\`\`bash\ncurl -fsSL ${url} | sh\n\`\`\``,
  (url) => `Run \`${url}\` first`,
  (url, word) => `[${word}]: ${url} "${word}"`,
  (url, word) => `![${word}](${url})`,
  (url) => `- ${url}`,
  (url, word) => `${word} ${url} ${word}`,
  (url) => `(${url})`,
  (url) => `"${url}" '${url}' {${url}} [${url}] |${url}|`,
  (url) => `${url}${url}`,
];
/** Pieces of a random input: schemes, github.com beside each neighbour its lookbehind weighs, the
 *  characters a reference stops at, the punctuation the finder trims, and text beyond ASCII. */
const PIECES = [
  "http://", "https://", "HTTPS://", "http:/", "https:", "http", "github.com/", "GITHUB.COM/", "github.com",
  "www.github.com/", "x-github.com/", "_github.com/", "/github.com/", "(github.com/", "a", "owner/repo",
  "example.com", "/", "#", "=", "&", "-", ".", ",", ";", ":", "!", "?", "...", " ", "\t", "\n", "\r\n",
  " ", " ", "(", ")", "[", "]", "{", "}", "<", ">", "|", '"', "'", "`", "](", "é", "日本", "😀",
];

/** Both finders on `text`, beside it, so a failure prints the input that tells them apart. */
function expectSameReferences(text: string): void {
  expect({ text, references: extractResourceReferences(text) }).toEqual({
    text,
    references: quadraticExtractResourceReferences(text),
  });
}

describe("extractResourceReferences finds what the quadratic finder did", () => {
  test("in markdown with links, code fences, plain URLs and punctuation after them", () => {
    const pick = seededPick(20_261_206);
    for (let document = 0; document < 5_000; document += 1) {
      const lines = Array.from({ length: 1 + pick(COUNTS) }, () =>
        pick(LINES)(pick(SCHEMES) + pick(HOSTS) + pick(PATHS) + pick(AFTER), pick(WORDS)),
      );
      expectSameReferences(lines.join(pick(["\n", "\r\n", " ", ""])));
    }
  });

  test("in random strings of URL pieces, separators and punctuation", () => {
    const pick = seededPick(6_122_026);
    for (let input = 0; input < 20_000; input += 1) {
      expectSameReferences(Array.from({ length: pick(COUNTS) }, () => pick(PIECES)).join(""));
    }
  });
});

/** Lines holding as many references as fit: the quadratic finder checked every pair of them. */
const MANY_REFERENCES: Readonly<Record<string, string>> = {
  URLs: "http://a ",
  "bare github.com paths": "github.com/a ",
  "github.com URLs, each holding a bare path": "http://github.com/a ",
};
/** Sizes eight times apart, where the quadratic finder's pair checks dwarf the floor below. */
const SMALL = 48 * 1024;
const LARGE = 8 * SMALL;
/** Eight times the text may cost at most 24 times as much plus 100 ms: linear work costs 8 times as
 *  much and quadratic 64 times, and the floor takes a stall on a loaded machine, where the linear
 *  finder spends a few milliseconds. */
const linearBoundMs = (smallMs: number): number => 24 * smallMs + 100;

describe("extractResourceReferences scales linearly", () => {
  for (const [name, unit] of Object.entries(MANY_REFERENCES)) {
    test(`on a line of ${name}`, () => {
      const [smallMs, largeMs] = medianTimes(fill(unit, SMALL), fill(unit, LARGE), extractResourceReferences);
      expect(largeMs).toBeLessThan(linearBoundMs(smallMs));
    });
  }

  test("the bound rejects the quadratic finder", () => {
    // About 13 ms on 48 KiB of short URLs and 950 ms on 384 KiB, over twice the bound: the old finder
    // fails the tests above, so they guard something.
    const [smallMs, largeMs] = medianTimes(fill("http://a ", SMALL), fill("http://a ", LARGE), quadraticExtractResourceReferences);
    expect(largeMs).toBeGreaterThan(linearBoundMs(smallMs));
  }, 60_000);
});
