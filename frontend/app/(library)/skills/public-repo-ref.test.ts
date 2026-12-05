import { describe, expect, test } from "bun:test";
import { parsePublicRepoRef } from "./public-repo-ref";

describe("parsePublicRepoRef", () => {
  test("accepts owner/name", () => {
    expect(parsePublicRepoRef("pub/skills")).toBe("pub/skills");
  });

  test("accepts GitHub http and https URLs", () => {
    expect(parsePublicRepoRef("https://github.com/pub/skills")).toBe("pub/skills");
    expect(parsePublicRepoRef("http://github.com/pub/skills")).toBe("pub/skills");
  });

  test("accepts the www GitHub host", () => {
    expect(parsePublicRepoRef("https://www.github.com/pub/skills")).toBe("pub/skills");
  });

  test("accepts a GitHub link without a scheme", () => {
    expect(parsePublicRepoRef("github.com/pub/skills")).toBe("pub/skills");
  });

  test("accepts a www GitHub link without a scheme", () => {
    expect(parsePublicRepoRef("www.github.com/pub/skills")).toBe("pub/skills");
  });

  test("strips a trailing .git suffix", () => {
    expect(parsePublicRepoRef("https://github.com/pub/skills.git")).toBe("pub/skills");
    expect(parsePublicRepoRef("pub/skills.git")).toBe("pub/skills");
  });

  test("accepts a scheme-less GitHub host case-insensitively", () => {
    expect(parsePublicRepoRef("GitHub.com/pub/skills")).toBe("pub/skills");
  });

  test("ignores path segments after owner and repository", () => {
    expect(parsePublicRepoRef("https://github.com/pub/skills/tree/main/x")).toBe("pub/skills");
  });

  test("accepts a trailing slash", () => {
    expect(parsePublicRepoRef("https://github.com/pub/skills/")).toBe("pub/skills");
  });

  test("rejects other and lookalike hosts", () => {
    expect(parsePublicRepoRef("https://gitlab.com/pub/skills")).toBeNull();
    expect(parsePublicRepoRef("https://github.com.evil.com/pub/skills")).toBeNull();
    expect(parsePublicRepoRef("https://github.com:444/pub/skills")).toBeNull();
  });

  test("rejects non-http protocols", () => {
    expect(parsePublicRepoRef("ftp://github.com/pub/skills")).toBeNull();
  });

  test("rejects URLs containing user information", () => {
    expect(parsePublicRepoRef("https://user:pass@github.com/pub/skills")).toBeNull();
  });

  test("rejects empty and whitespace-only values", () => {
    expect(parsePublicRepoRef("")).toBeNull();
    expect(parsePublicRepoRef("   ")).toBeNull();
  });

  test("rejects a single path segment", () => {
    expect(parsePublicRepoRef("https://github.com/pub")).toBeNull();
  });

  test("rejects invalid repository characters", () => {
    expect(parsePublicRepoRef("pub/skill space")).toBeNull();
    expect(parsePublicRepoRef("https://github.com/pub/skill%20space")).toBeNull();
  });
});
