import { describe, expect, test } from "bun:test";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { asRecord, isRecord } from "../src/record";

class ExampleRecord {
  readonly value = "example";
}

async function tsFilesUnder(dir: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...await tsFilesUnder(full));
    else if (entry.name.endsWith(".ts")) files.push(full);
  }
  return files;
}

describe("record helpers", () => {
  const nullPrototype = Object.create(null) as Record<string, unknown>;
  const object = { value: "example" };
  const instance = new ExampleRecord();
  const date = new Date("2026-01-01T00:00:00.000Z");

  const cases: ReadonlyArray<readonly [string, unknown, boolean]> = [
    ["null", null, false],
    ["undefined", undefined, false],
    ["an array", [], false],
    ["a string", "value", false],
    ["a number", 1, false],
    ["a boolean", true, false],
    ["a bigint", 1n, false],
    ["a symbol", Symbol("value"), false],
    ["a function", () => undefined, false],
    ["an object", object, true],
    ["a null-prototype object", nullPrototype, true],
    // Date and class instances are records here, matching the behavior of the replaced helpers.
    ["a class instance", instance, true],
    ["a Date", date, true],
  ];

  test.each(cases)("isRecord handles %s", (_name, value, expected) => {
    expect(isRecord(value)).toBe(expected);
  });

  test.each(cases)("asRecord handles %s", (_name, value, expected) => {
    if (expected) {
      expect(asRecord(value)).toBe(value as Record<string, unknown>);
    } else {
      expect(asRecord(value)).toBeNull();
    }
  });

  test("keeps record helper declarations in the shared module", async () => {
    const srcDir = join(import.meta.dir, "..", "src");
    expect((await stat(srcDir)).isDirectory()).toBe(true);
    const paths = (await tsFilesUnder(srcDir))
      .filter((path) => path !== join(srcDir, "record.ts"));

    let filesRead = 0;
    for (const path of paths) {
      const source = await Bun.file(path).text();
      filesRead += 1;
      expect(source, path).not.toMatch(
        /function\s+(?:isRecord|record|asRecord)\s*\(|(?:const|let|var)\s+(?:isRecord|record|asRecord)\s*=\s*(?:function\b|(?:async\s*)?(?:\([^)]*\)(?:\s*:\s*[^=\n]+)?|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>)/,
      );
    }
    expect(filesRead).toBeGreaterThan(0);
  });
});
