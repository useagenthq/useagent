import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { AgentDisclosure } from "./agent-disclosure";

describe("AgentDisclosure", () => {
  test("hides closed content from interaction and accessibility", () => {
    const html = renderToStaticMarkup(<AgentDisclosure open={false}>Details</AgentDisclosure>);

    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain('inert=""');
    expect(html).toContain("height:0");
    expect(html).toContain("pointer-events:none");
  });

  test("uses the default and custom open heights", () => {
    const defaultHtml = renderToStaticMarkup(<AgentDisclosure open>Details</AgentDisclosure>);
    const customHtml = renderToStaticMarkup(
      <AgentDisclosure open openHeight={240}>
        Details
      </AgentDisclosure>,
    );

    expect(defaultHtml).not.toContain('aria-hidden="true"');
    expect(defaultHtml).toContain("height:auto");
    expect(customHtml).toContain("height:240px");
  });

  test("merges class names and passes element props through", () => {
    const html = renderToStaticMarkup(
      <AgentDisclosure
        open
        id="details"
        role="region"
        aria-labelledby="details-label"
        data-state="ready"
        className="custom-disclosure"
      >
        Details
      </AgentDisclosure>,
    );

    expect(html).toContain('class="overflow-hidden custom-disclosure"');
    expect(html).toContain('id="details"');
    expect(html).toContain('role="region"');
    expect(html).toContain('aria-labelledby="details-label"');
    expect(html).toContain('data-state="ready"');
  });

  test("is the only AgentDisclosure definition in frontend components", () => {
    const directory = join(import.meta.dir, "..");

    expect(existsSync(directory)).toBe(true);

    const readTypeScriptFiles = (currentDirectory: string): string[] =>
      readdirSync(currentDirectory, { withFileTypes: true }).flatMap((entry) => {
        if (entry.name === "node_modules") return [];

        const path = join(currentDirectory, entry.name);
        if (entry.isDirectory()) return readTypeScriptFiles(path);
        return entry.isFile() && /\.tsx?$/.test(entry.name) ? [path] : [];
      });

    const testFile = join(import.meta.dir, "agent-disclosure.test.tsx");
    const filesToRead = readTypeScriptFiles(directory).filter((file) => file !== testFile);
    const definitionPattern = /\b(function|const|let)\s+AgentDisclosure\b/;
    const definitions = filesToRead.filter((file) =>
      definitionPattern.test(readFileSync(file, "utf8")),
    );

    expect(filesToRead.length).toBeGreaterThan(0);
    expect(definitions).toEqual([join(import.meta.dir, "agent-disclosure.tsx")]);
  });
});
