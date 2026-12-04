import { describe, expect, test } from "bun:test";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import { shellQuote } from "./shell-quote";

async function filesUnder(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = await Promise.all(entries.map((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return filesUnder(path);
    return entry.isFile() ? [path] : [];
  }));
  return files.flat();
}

describe("shellQuote", () => {
  test("quotes literal shell values", () => {
    expect(shellQuote("")).toBe("''");
    expect(shellQuote("two words")).toBe("'two words'");
    expect(shellQuote("it's")).toBe("'it'\\''s'");
    expect(shellQuote("'''")).toBe("''\\'''\\'''\\'''");
    expect(shellQuote("line 1\n$HOME `echo hi`")).toBe("'line 1\n$HOME `echo hi`'");
  });

  test("round-trips tricky values through POSIX sh", () => {
    const values = [
      "",
      "two words",
      "it's quoted",
      "'''",
      "line 1\n$HOME `echo hi`",
    ];
    for (const value of values) {
      const result = Bun.spawnSync(["sh", "-c", `printf %s ${shellQuote(value)}`]);
      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString()).toBe(value);
    }
  });

  test("keeps the single-quote escape implementation in this helper only", async () => {
    const sourceRoot = join(import.meta.dir, "..");
    expect((await stat(sourceRoot)).isDirectory()).toBe(true);
    const files = (await filesUnder(sourceRoot)).filter(
      (path) => /\.(?:ts|tsx|js|mjs)$/.test(path) && !path.endsWith(".test.ts"),
    );
    const contents = await Promise.all(files.map(async (path) => ({
      path,
      source: await readFile(path, "utf8"),
    })));
    expect(contents.length).toBeGreaterThan(0);
    const escapes = ["'\\\\''", "'\"'\"'"];
    const implementations = contents
      .filter(({ source }) => escapes.some((escape) => source.includes(escape)))
      .map(({ path }) => relative(sourceRoot, path));
    expect(implementations).toEqual(["util/shell-quote.ts"]);
  });
});
