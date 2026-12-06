import { describe, expect, test } from "bun:test";
import { trimTrailingChars } from "./trim-trailing";

describe("trimTrailingChars", () => {
  test("handles an empty string", () => {
    expect(trimTrailingChars("", ".")).toBe("");
  });

  test("returns text with nothing to trim", () => {
    expect(trimTrailingChars("plain", ".")).toBe("plain");
  });

  test("trims a string made entirely of selected characters", () => {
    expect(trimTrailingChars("...", ".")).toBe("");
  });

  test("keeps selected characters inside the text", () => {
    expect(trimTrailingChars("a.b...", ".")).toBe("a.b");
  });

  test("trims every character in a multi-character set", () => {
    expect(trimTrailingChars("value?!:", "!?:;")).toBe("value");
  });
});
