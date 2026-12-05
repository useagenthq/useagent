import { describe, expect, test } from "bun:test";
import { parseSkillMarkdown } from "./import";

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
