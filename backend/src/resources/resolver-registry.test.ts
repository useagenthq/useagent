import { describe, expect, test } from "bun:test";
import { extractResourceReferences } from "./resolver-registry";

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
