import { describe, expect, test } from "bun:test";
import { contentDisposition } from "./content-disposition";

describe("contentDisposition", () => {
  test("defaults to an attachment for a plain ASCII name", () => {
    expect(contentDisposition("report.pdf")).toBe(
      "attachment; filename=\"report.pdf\"; filename*=UTF-8''report.pdf",
    );
  });

  test("uses an inline disposition when requested", () => {
    expect(contentDisposition("report.pdf", true)).toBe(
      "inline; filename=\"report.pdf\"; filename*=UTF-8''report.pdf",
    );
  });

  test("uses an ASCII fallback and UTF-8 encoding for a non-ASCII name", () => {
    expect(contentDisposition("résumé ü.pdf", false)).toBe(
      "attachment; filename=\"r_sum_ _.pdf\"; filename*=UTF-8''r%C3%A9sum%C3%A9%20%C3%BC.pdf",
    );
  });

  test("replaces quotes and backslashes only in the fallback name", () => {
    expect(contentDisposition('say "hi"\\back.txt')).toBe(
      "attachment; filename=\"say _hi__back.txt\"; filename*=UTF-8''say%20%22hi%22%5Cback.txt",
    );
  });

  test("percent-encodes apostrophes, parentheses, and asterisks", () => {
    expect(contentDisposition("'()*")).toBe(
      "attachment; filename=\"'()*\"; filename*=UTF-8''%27%28%29%2A",
    );
  });
});
