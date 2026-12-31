// Bundled file lists are asserted on the rendered GitHub import flow. The real
// API helpers call a stubbed fetch for repository discovery, scan, and import.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { ONLY_SKILL_MD_IMPORTED } from "./skill-files";

if (typeof window === "undefined") GlobalRegistrator.register({ url: "http://localhost:3000/" });

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { GithubImportSection } = await import("./github-import-section");

const originalFetch = globalThis.fetch;
let candidates: Record<string, unknown>[];
let importRequests: string[];
let root: ReturnType<typeof createRoot> | null = null;
let container: HTMLElement | null = null;

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function button(label: string): HTMLButtonElement {
  const match = Array.from(container?.querySelectorAll("button") ?? []).find((element) =>
    (element.textContent ?? "").includes(label),
  );
  if (!match) throw new Error(`no button labelled ${label}`);
  return match;
}

async function click(element: HTMLElement) {
  await act(async () => {
    element.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  });
  await flush();
}

async function scanRepository() {
  const input = container?.querySelector<HTMLInputElement>(
    'input[placeholder="owner/name or https://github.com/owner/name"]',
  );
  if (!input) throw new Error("public repository input not found");
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set?.call(
      input,
      "acme/skills",
    );
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  await flush();
  await click(button("Scan repository"));
}

function candidate(
  path: string,
  name: string,
  options?: {
    files?: string[];
    filesTruncated?: boolean;
    alreadyImported?: boolean;
  },
) {
  return {
    path,
    name,
    description: `${name} description.`,
    sizeBytes: 120,
    alreadyImported: options?.alreadyImported ?? false,
    ...(options?.files !== undefined ? { files: options.files } : {}),
    ...(options?.filesTruncated !== undefined ? { filesTruncated: options.filesTruncated } : {}),
  };
}

function checkboxInput(name: string): HTMLInputElement {
  const match = container?.querySelector<HTMLInputElement>(
    `input[type="checkbox"][aria-label="Import ${name}"]`,
  );
  if (!match) throw new Error(`no checkbox input for ${name}`);
  return match;
}

function exactText(text: string): HTMLElement | undefined {
  return Array.from(container?.querySelectorAll<HTMLElement>("p") ?? []).find(
    (element) => element.textContent === text,
  );
}

beforeEach(async () => {
  candidates = [];
  importRequests = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (path === "/api/repos") return Response.json({ repos: [] });
    if (path.startsWith("/api/skills/import/scan?")) {
      return Response.json({
        repo: "acme/skills",
        sha: "1234567890",
        candidates,
        skipped: [],
        truncated: false,
      });
    }
    if (path === "/api/skills/import" && init?.method === "POST") {
      importRequests.push(String(init.body));
      return Response.json({ repo: "acme/skills", sha: "0987654321", results: [] });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<GithubImportSection onImported={() => undefined} />);
  });
  await flush();
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

describe("GithubImportSection bundled files", () => {
  test("shows a closed details list and note when a skill has bundled files", async () => {
    candidates = [
      candidate("skills/deploy/SKILL.md", "Deploy skill", {
        files: ["SKILL.md", "references/checklist.md", "scripts/run.sh"],
        filesTruncated: false,
      }),
    ];

    await scanRepository();

    const detailsList = Array.from(container?.querySelectorAll<HTMLDetailsElement>("details") ?? []);
    expect(detailsList).toHaveLength(1);
    const details = detailsList[0];
    if (!details) throw new Error("bundled files details not found");
    expect(details.open).toBe(false);
    expect(details.querySelector("summary")?.textContent).toBe("Files (3)");
    expect(details.querySelector("p")?.textContent).toBe(
      "SKILL.md, references/checklist.md, scripts/run.sh",
    );

    const list = container?.querySelector("ul");
    const note = exactText(ONLY_SKILL_MD_IMPORTED);
    if (!list || !note) throw new Error("result list or bundled files note not found");
    expect(Boolean(list.compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(
      true,
    );
  });

  test("marks a truncated file list with a plus count and trailing text", async () => {
    const files = [
      "SKILL.md",
      ...Array.from({ length: 19 }, (_, index) => `scripts/step-${index + 1}.sh`),
    ];
    candidates = [
      candidate("skills/large/SKILL.md", "Large skill", {
        files,
        filesTruncated: true,
      }),
    ];

    await scanRepository();

    const details = container?.querySelector<HTMLDetailsElement>("details");
    if (!details) throw new Error("truncated files details not found");
    expect(details.open).toBe(false);
    expect(details.querySelector("summary")?.textContent).toBe("Files (20+)");
    const fileText = details.querySelector("p")?.textContent ?? "";
    expect(fileText).toBe(`${files.join(", ")} and more`);
    expect(exactText(ONLY_SKILL_MD_IMPORTED)).toBeDefined();
  });

  test("shows no details or note when no other file is known", async () => {
    candidates = [
      candidate("skills/plain/SKILL.md", "Plain skill", {
        files: ["SKILL.md"],
        filesTruncated: false,
      }),
      candidate("skills/lower/skill.md", "Lowercase skill", {
        files: ["skill.md"],
        filesTruncated: false,
      }),
      candidate("skills/cut/SKILL.md", "Skill in a cut listing", {
        files: ["SKILL.md"],
        filesTruncated: true,
      }),
      candidate("skills/legacy/SKILL.md", "Legacy skill"),
    ];

    await scanRepository();

    expect(container?.querySelectorAll("details")).toHaveLength(0);
    expect(container?.textContent).not.toContain("Files (");
    expect(exactText(ONLY_SKILL_MD_IMPORTED)).toBeUndefined();
  });

  test("opening bundled file details does not change selected skills for import", async () => {
    candidates = [
      candidate("skills/deploy/SKILL.md", "Deploy skill", {
        files: ["SKILL.md", "scripts/run.sh"],
        filesTruncated: false,
        alreadyImported: false,
      }),
      candidate("skills/review/SKILL.md", "Review skill", {
        files: ["SKILL.md", "references/guide.md"],
        filesTruncated: false,
        alreadyImported: true,
      }),
    ];

    await scanRepository();

    expect(checkboxInput("Deploy skill").checked).toBe(true);
    expect(checkboxInput("Review skill").checked).toBe(false);

    const detailsList = Array.from(container?.querySelectorAll<HTMLDetailsElement>("details") ?? []);
    expect(detailsList).toHaveLength(2);
    const [deployDetails, reviewDetails] = detailsList;
    const deploySummary = deployDetails?.querySelector("summary");
    const reviewSummary = reviewDetails?.querySelector("summary");
    if (!deployDetails || !reviewDetails || !deploySummary || !reviewSummary) {
      throw new Error("bundled files details or summary not found");
    }

    await click(deploySummary);
    expect(deployDetails.open).toBe(true);
    expect(checkboxInput("Deploy skill").checked).toBe(true);
    expect(checkboxInput("Review skill").checked).toBe(false);

    await click(reviewSummary);
    expect(reviewDetails.open).toBe(true);
    expect(checkboxInput("Deploy skill").checked).toBe(true);
    expect(checkboxInput("Review skill").checked).toBe(false);

    await click(button("Import selected (1)"));
    expect(importRequests).toEqual([
      '{"repo":"acme/skills","paths":["skills/deploy/SKILL.md"]}',
    ]);
  });
});
