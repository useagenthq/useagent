import { describe, expect, test } from "bun:test";
import { codePointCut, truncate } from "./truncate";

describe("truncate", () => {
  test("drops an emoji whole when only its high surrogate reaches the cut", () => {
    expect(truncate("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa😀bbb", 80)).toBe(
      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa…",
    );
  });

  test("keeps an emoji whole when both surrogate units fit", () => {
    expect(truncate("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa😀bbb", 80)).toBe(
      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa😀…",
    );
  });

  test("returns text unchanged when its length is within the maximum", () => {
    expect(truncate("ok 😀", 5)).toBe("ok 😀");
  });

  test("trims trailing whitespace before the ellipsis", () => {
    expect(truncate("abc   xyz", 6)).toBe("abc…");
  });

  test("keeps trailing whitespace before the ellipsis when asked", () => {
    expect(truncate("abc   xyz", 6, { trimEnd: false })).toBe("abc  …");
  });

  test("keeps an emoji whole when trailing whitespace is kept", () => {
    expect(truncate("ab😀cd", 4, { trimEnd: false })).toBe("ab…");
  });
});

describe("codePointCut", () => {
  test("moves a cut off a surrogate pair boundary", () => {
    expect(codePointCut("a😀b", 2)).toBe(1);
  });

  test("never moves past the end of the text", () => {
    expect(codePointCut("a😀b", 4)).toBe(4);
    expect(codePointCut("a😀b", 100)).toBe(4);
  });
});
