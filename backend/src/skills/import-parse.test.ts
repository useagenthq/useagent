import { describe, expect, test } from "bun:test";
import { h2Heading, parseSkillMarkdown } from "./import";

const HEADING_ALPHABET = ["#", " ", "\t", "\r", "\n", "\u2028", "\u00a0", "a", ":"];

function forEachString(maxLength: number, visit: (value: string) => void): number {
  let count = 0;
  const generate = (prefix: string, remaining: number): void => {
    if (remaining === 0) {
      visit(prefix);
      count++;
      return;
    }
    for (const char of HEADING_ALPHABET) generate(prefix + char, remaining - 1);
  };

  for (let length = 0; length <= maxLength; length++) generate("", length);
  return count;
}

function expectOldHeadingMatch(value: string): void {
  const expected = /^##\s+(.+?)\s*$/.exec(value)?.[1] ?? null;
  const actual = h2Heading(value);
  if (actual !== expected) expect(actual, JSON.stringify(value)).toBe(expected);
}

describe("h2Heading", () => {
  test("is equivalent to the old regex over exhaustive short inputs", () => {
    const prefixedCount = forEachString(5, (suffix) => expectOldHeadingMatch(`##${suffix}`));
    const unprefixedCount = forEachString(6, expectOldHeadingMatch);

    expect(prefixedCount).toBe(66_430);
    expect(unprefixedCount).toBe(597_871);
  });

  test("preserves literal old-regex edge cases", () => {
    expect(h2Heading("## Verify:\r")).toBe("Verify:");
    expect(h2Heading("## Verify:\u2028")).toBe("Verify:");
    expect(h2Heading("##   ")).toBe(" ");
    expect(h2Heading("##\t\r")).toBeNull();
    expect(h2Heading("## \t\r")).toBe("\t");
    expect(h2Heading("## a\rb")).toBeNull();
    expect(h2Heading("##x")).toBeNull();
  });

  test("handles long adversarial headings in under 1000 ms each", () => {
    for (const value of [
      `## a${" ".repeat(65_500)}\r`,
      `## a${" ".repeat(65_500)}\u2028`,
      `## a${" ".repeat(65_000)}x`,
    ]) {
      const startedAt = performance.now();
      const heading = h2Heading(value);
      const elapsed = performance.now() - startedAt;

      expect(heading).toBe(value.slice(3).trim());
      expect(elapsed).toBeLessThan(1000);
    }
  });
});

describe("parseSkillMarkdown headings", () => {
  test("preserves heading parsing edge cases", () => {
    expect(parseSkillMarkdown("##   ", "f")).toEqual({
      name: "f",
      description: "",
      sections: { overview: [""], procedure: [], verify: [] },
    });
    expect(parseSkillMarkdown("##\tTitle  ", "f")).toEqual({
      name: "f",
      description: "",
      sections: { overview: ["Title"], procedure: [], verify: [] },
    });
    expect(parseSkillMarkdown("## Verify:", "f")).toEqual({
      name: "f",
      description: "",
      sections: { overview: [], procedure: [], verify: [] },
    });
    expect(parseSkillMarkdown("### Deeper", "f")).toEqual({
      name: "f",
      description: "",
      sections: { overview: ["### Deeper"], procedure: [], verify: [] },
    });
  });

  test("classifies a heading with a long punctuation run in under 1000 ms", () => {
    const markdown = `## ${":".repeat(65_000)}x`;

    const startedAt = performance.now();
    const parsed = parseSkillMarkdown(markdown, "f");
    const elapsed = performance.now() - startedAt;

    expect(parsed.name).toBe("f");
    expect(parsed.description).toBe("");
    expect(parsed.sections.overview).toHaveLength(1);
    expect(parsed.sections.overview[0]?.length).toBe(65_001);
    expect(parsed.sections.overview[0]?.at(0)).toBe(":");
    expect(parsed.sections.overview[0]?.at(-1)).toBe("x");
    expect(parsed.sections.procedure).toEqual([]);
    expect(parsed.sections.verify).toEqual([]);
    expect(elapsed).toBeLessThan(1000);
  });

  test("splits a heading with a long whitespace run in under 1000 ms", () => {
    const markdown = `## a${" ".repeat(65_000)}x`;

    const startedAt = performance.now();
    const parsed = parseSkillMarkdown(markdown, "f");
    const elapsed = performance.now() - startedAt;

    expect(parsed.name).toBe("f");
    expect(parsed.description).toBe("");
    expect(parsed.sections.overview).toHaveLength(1);
    expect(parsed.sections.overview[0]?.length).toBe(65_002);
    expect(parsed.sections.overview[0]?.at(0)).toBe("a");
    expect(parsed.sections.overview[0]?.at(1)).toBe(" ");
    expect(parsed.sections.overview[0]?.at(-2)).toBe(" ");
    expect(parsed.sections.overview[0]?.at(-1)).toBe("x");
    expect(parsed.sections.procedure).toEqual([]);
    expect(parsed.sections.verify).toEqual([]);
    expect(elapsed).toBeLessThan(1000);
  });
});
