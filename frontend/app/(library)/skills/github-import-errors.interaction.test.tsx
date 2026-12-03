// GitHub import failures are asserted on the rendered section. The real API
// helpers call a stubbed fetch for the repository list, scan, and import.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

if (typeof window === "undefined") GlobalRegistrator.register({ url: "http://localhost:3000/" });

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { GithubImportSection } = await import("./github-import-section");

const originalFetch = globalThis.fetch;
let scanResponse: () => Response;
let importResponse: () => Response;
let root: ReturnType<typeof createRoot> | null = null;
let container: HTMLElement | null = null;

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function button(label: string, scope: ParentNode = document.body): HTMLButtonElement {
  const match = Array.from(scope.querySelectorAll("button")).find((element) =>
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

async function chooseRepo() {
  await click(button("Choose a repository", container ?? document.body));
  const option = Array.from(document.body.querySelectorAll<HTMLElement>("[cmdk-item]")).find(
    (element) => element.textContent === "acme/skills",
  );
  if (!option) throw new Error("repository option did not open");
  await click(option);
}

beforeEach(async () => {
  scanResponse = () => new Response("unavailable", { status: 500 });
  importResponse = () => new Response("unavailable", { status: 500 });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (path === "/api/repos") {
      return Response.json({ repos: [{ full_name: "acme/skills" }] });
    }
    if (path.startsWith("/api/skills/import/scan?")) return scanResponse();
    if (path === "/api/skills/import" && init?.method === "POST") return importResponse();
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<GithubImportSection onImported={() => {}} />);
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

describe("GithubImportSection failures", () => {
  test("shows the selected repository when scanning fails", async () => {
    await chooseRepo();
    await click(button("Scan repository", container ?? document.body));

    expect(container?.textContent).toContain(
      "Could not scan acme/skills. Try again in a moment.",
    );
  });

  test("shows the import failure after a successful scan", async () => {
    scanResponse = () =>
      Response.json({
        repo: "acme/skills",
        sha: "1234567890",
        candidates: [
          {
            path: ".claude/skills/review/SKILL.md",
            name: "Review changes",
            description: "Review a change carefully.",
            sizeBytes: 120,
            alreadyImported: false,
          },
        ],
        skipped: [],
        truncated: false,
      });
    await chooseRepo();
    await click(button("Scan repository", container ?? document.body));
    await click(button("Import selected", container ?? document.body));

    expect(container?.textContent).toContain(
      "Could not import the selected skills. Try again in a moment.",
    );
  });
});
