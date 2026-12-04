import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import * as mod from "../src/index";

const EXPECTED_FORMATS = [
  "DOCX",
  "XLSX",
  "PPTX",
  "PDF",
  "HTML, text, CSV, JSON",
  "ZIP bundle",
] as const;

function currentContractRows(readme: string): string[][] {
  const section = readme.match(/## Current Contract\s+([\s\S]*?)(?=\n## )/)?.[1];
  expect(section, "README must contain a Current Contract section").toBeDefined();

  const rows = section!
    .split("\n")
    .filter((line) => line.startsWith("|") && !/^\|\s*(?:Format|-)/.test(line))
    .map((line) => line.slice(1, -1).split("|").map((cell) => cell.trim()));
  expect(rows.length, "Current Contract table must contain format rows").toBeGreaterThan(0);
  for (const row of rows) {
    expect(row, `malformed Current Contract row: ${row.join(" | ")}`).toHaveLength(4);
  }
  return rows;
}

function withoutImports(source: string): string {
  return source.replace(/^\s*import[\s\S]*?;\s*$/gm, "");
}

describe("README contract", () => {
  test("names exports that src/index.ts has and that other package tests use outside their imports", async () => {
    const readmeFile = Bun.file(path.join(import.meta.dir, "../README.md"));
    expect(await readmeFile.exists(), "README.md must exist").toBe(true);
    const readme = await readmeFile.text();
    expect(readme.trim(), "README.md must not be empty").not.toBe("");

    const rows = currentContractRows(readme);
    expect(rows.map(([format]) => format)).toEqual([...EXPECTED_FORMATS]);
    // Each Create/export and Import/extract cell names the export that does it, or says N/A.
    for (const [format, create, extract] of rows) {
      for (const cell of [create!, extract!]) {
        expect(
          cell === "N/A" || /^`[A-Za-z_$][\w$]*`(?:, `[A-Za-z_$][\w$]*`)*$/.test(cell),
          `${format}: "${cell}" must name an export or say N/A`,
        ).toBe(true);
      }
    }

    const identifiers = new Set(
      rows.flatMap((row) =>
        [...row.join(" ").matchAll(/`([A-Za-z_$][\w$]*)`/g)].map((match) => match[1]!)
      ),
    );
    expect(identifiers.size, "Current Contract must name its public API").toBeGreaterThan(0);

    const testDir = import.meta.dir;
    const testFiles = [...new Bun.Glob("*.test.ts").scanSync(testDir)]
      .filter((file) => file !== "readme-contract.test.ts")
      .sort();
    expect(testFiles.length, "must find package tests other than this contract test").toBeGreaterThan(0);
    const testSources = await Promise.all(
      testFiles.map(async (file) => {
        const testFile = Bun.file(path.join(testDir, file));
        expect(await testFile.exists(), `${file} must exist`).toBe(true);
        return { file, source: await testFile.text() };
      }),
    );
    expect(testSources).toHaveLength(testFiles.length);
    for (const { file, source } of testSources) {
      expect(source.length, `${file} must have been read`).toBeGreaterThan(0);
    }

    for (const identifier of identifiers) {
      expect(mod, `${identifier} must be exported by src/index.ts`).toHaveProperty(identifier);
      expect(
        testSources.some(({ source }) =>
          new RegExp(`\\b${identifier}\\s*(?:\\(|,|\\))`).test(withoutImports(source))
        ),
        `${identifier} must appear as a call or argument outside the imports of another package test`,
      ).toBe(true);
    }
  });
});
