// frontend/test/happy-dom-preload.ts must leave no browser globals behind for server-render tests. It runs in a
// fresh Bun process, because this test process has already loaded the preload.
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";

const FRONTEND = join(import.meta.dir, "..", "..");
const PRELOAD = join(FRONTEND, "test", "happy-dom-preload.ts");

const SCRIPT = `
const strings = new Set(Object.getOwnPropertyNames(globalThis));
const symbols = new Set(Object.getOwnPropertySymbols(globalThis));
await import(${JSON.stringify(PRELOAD)});
console.log(JSON.stringify({
  window: typeof window,
  document: typeof document,
  strings: Object.getOwnPropertyNames(globalThis).filter((key) => !strings.has(key)),
  symbols: Object.getOwnPropertySymbols(globalThis).filter((key) => !symbols.has(key)).map(String),
}));
`;

describe("happy-dom test preload", () => {
  test("loads Radix's layout effect with a DOM and leaves no globals behind", () => {
    expect(existsSync(PRELOAD)).toBe(true);
    const run = Bun.spawnSync([process.execPath, "-e", SCRIPT], { cwd: FRONTEND });
    expect(run.exitCode).toBe(0);
    const result = JSON.parse(run.stdout.toString().trim().split("\n").at(-1) ?? "{}");
    expect(result).toEqual({ window: "undefined", document: "undefined", strings: [], symbols: [] });
  });
});
