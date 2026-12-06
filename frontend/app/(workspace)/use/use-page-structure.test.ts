import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

test("the workspace page uses AppShell's main without adding another main or extra padding", () => {
  const source = readFileSync(join(import.meta.dir, "page.tsx"), "utf8");

  expect(source).toContain('<div className="mx-auto w-full max-w-2xl p-6 lg:p-8">');
  expect(source).not.toContain("<main");
  expect(source).not.toContain("px-6 py-10");
});

test("the lab page passes its click handler from a client showcase", () => {
  const labDir = resolve(import.meta.dir, "../../lab/use-skill");
  const page = readFileSync(join(labDir, "page.tsx"), "utf8");
  const showcase = readFileSync(join(labDir, "use-skill-showcase.tsx"), "utf8");

  expect(page).toContain("<UseSkillShowcase />");
  expect(page).toContain('<div className="mx-auto w-full max-w-2xl p-6 lg:p-8">');
  expect(page).not.toContain('<main className="mx-auto w-full max-w-2xl px-6 py-10">');
  expect(page).not.toContain("onUse={() => {}}");
  expect(showcase).toStartWith('"use client";');
  expect(showcase).toContain("onUse={() => {}}");
});
