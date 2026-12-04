import { describe, expect, test } from "bun:test";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";

const srcDir = join(import.meta.dir, "..", "src");

describe("agent-client source size", () => {
  test("keeps every source file at or below 500 lines", async () => {
    expect((await stat(srcDir)).isDirectory()).toBe(true);
    const paths = (await readdir(srcDir))
      .filter((path) => path.endsWith(".ts"))
      .map((path) => join(srcDir, path));
    expect(paths.length).toBeGreaterThan(0);

    let filesRead = 0;
    for (const path of paths) {
      const file = Bun.file(path);
      expect(await file.exists()).toBe(true);
      const source = await file.text();
      filesRead += 1;
      const lines = source.split("\n").length - (source.endsWith("\n") ? 1 : 0);
      expect(lines, path).toBeLessThanOrEqual(500);
    }
    expect(filesRead).toBeGreaterThan(0);
  });
});
