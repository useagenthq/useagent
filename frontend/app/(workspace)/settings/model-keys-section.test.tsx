import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { RunnerSettingsProvider } from "@/components/runners/runner-settings-context";
import SettingsPage from "./page";

test("the model keys section uses plain member-facing copy", () => {
  const page = renderToStaticMarkup(
    createElement(RunnerSettingsProvider, null, createElement(SettingsPage)),
  );
  const start = page.indexOf('<section id="providers"');
  const end = page.indexOf('<section id="integrations"');
  const section = page
    .slice(start, end)
    .replace(/<[^>]*>/g, " ")
    .replace(/&[^;]+;/g, " ")
    .replace(/\s+/g, " ");

  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  expect(section).toContain("Model keys");
  expect(section).toContain("Add your own model keys or use an included key.");
  expect(section).not.toContain("0 of 4");
  expect(section).not.toContain("set up");
  expect(section).toContain("Loading model keys.");
  expect(section).not.toMatch(
    /\b(?:runs?|engines?|deployments?|sandboxes?|metadata|snapshots?)\b|provider connections?/i,
  );
});
