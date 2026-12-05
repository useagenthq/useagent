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
let scanResponse: () => Response | Promise<Response>;
let importResponse: () => Response | Promise<Response>;
let scanRequests: string[];
let importRequests: string[];
let importedCount: number;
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

async function typePublicRepo(value: string) {
  const input = container?.querySelector<HTMLInputElement>(
    'input[placeholder="owner/name or https://github.com/owner/name"]',
  );
  if (!input) throw new Error("public repository input not found");
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set?.call(
      input,
      value,
    );
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  await flush();
  return input;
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
  scanRequests = [];
  importRequests = [];
  importedCount = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (path === "/api/repos") {
      return Response.json({ repos: [{ full_name: "acme/skills" }] });
    }
    if (path.startsWith("/api/skills/import/scan?")) {
      scanRequests.push(path);
      return scanResponse();
    }
    if (path === "/api/skills/import" && init?.method === "POST") {
      importRequests.push(String(init.body));
      return importResponse();
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <GithubImportSection
        onImported={() => {
          importedCount += 1;
        }}
      />,
    );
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

  test("imports from the canonical repository returned by the scan", async () => {
    scanResponse = () =>
      Response.json({
        repo: "Pub/Skills",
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
    await typePublicRepo("github.com/pub/skills");
    await click(button("Scan repository", container ?? document.body));
    await click(button("Import selected", container ?? document.body));

    expect(importRequests).toEqual([
      '{"repo":"Pub/Skills","paths":[".claude/skills/review/SKILL.md"]}',
    ]);
  });

  test("pasting a GitHub URL enables scan and uses the normalized repository", async () => {
    scanResponse = () =>
      Response.json({
        repo: "pub/skills",
        sha: "1234567890",
        candidates: [],
        skipped: [],
        truncated: false,
      });
    await typePublicRepo("https://github.com/pub/skills");
    const scanButton = button("Scan repository", container ?? document.body);
    expect(scanButton.disabled).toBe(false);

    await click(scanButton);

    expect(scanRequests).toEqual(["/api/skills/import/scan?repo=pub%2Fskills"]);
  });

  test("an invalid pasted repository shows a hint and keeps scan disabled", async () => {
    const input = await typePublicRepo("https://gitlab.com/pub/skills");

    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.getAttribute("aria-describedby")).not.toBeNull();
    expect(container?.textContent).toContain("Enter owner/name or a github.com link.");
    expect(button("Scan repository", container ?? document.body).disabled).toBe(true);
  });

  test("a 403 for a pasted repository names private or unavailable access", async () => {
    scanResponse = () => new Response("forbidden", { status: 403 });
    await typePublicRepo("https://github.com/pub/skills");
    await click(button("Scan repository", container ?? document.body));

    expect(container?.textContent).toContain(
      "pub/skills was not found, is private, or GitHub is not connected for this organization.",
    );
  });

  test("a 429 scan shows the backend rate-limit message", async () => {
    const message =
      "GitHub's rate limit for this organization's GitHub connection was reached. Try again after 2030-01-01T00:00:00.000Z.";
    scanResponse = () => Response.json({ error: message }, { status: 429 });
    await typePublicRepo("https://github.com/pub/skills");
    await click(button("Scan repository", container ?? document.body));

    expect(container?.textContent).toContain(message);
  });

  test("a 429 scan without a backend message uses the fixed fallback", async () => {
    scanResponse = () => new Response("limited", { status: 429 });
    await typePublicRepo("https://github.com/pub/skills");
    await click(button("Scan repository", container ?? document.body));

    expect(container?.textContent).toContain("GitHub rate limit was reached. Try again later.");
  });

  test("a 413 scan shows the server size message", async () => {
    scanResponse = () =>
      Response.json(
        { error: "pub/huge is too large to scan (1954 MB; the limit is 1024 MB)." },
        { status: 413 },
      );
    await typePublicRepo("https://github.com/pub/huge");
    await click(button("Scan repository", container ?? document.body));

    expect(container?.textContent).toContain(
      "pub/huge is too large to scan (1954 MB; the limit is 1024 MB).",
    );
  });

  test("a 429 import shows the backend rate-limit message", async () => {
    scanResponse = () =>
      Response.json({
        repo: "acme/skills",
        sha: "1234567890",
        candidates: [
          {
            path: "skills/review/SKILL.md",
            name: "Review changes",
            description: "Review a change carefully.",
            sizeBytes: 120,
            alreadyImported: false,
          },
        ],
        skipped: [],
        truncated: false,
      });
    const message =
      "GitHub's rate limit for this organization's GitHub connection was reached. Try again after 2030-01-01T00:00:00.000Z.";
    importResponse = () => Response.json({ error: message }, { status: 429 });
    await chooseRepo();
    await click(button("Scan repository", container ?? document.body));
    await click(button("Import selected", container ?? document.body));

    expect(container?.textContent).toContain(message);
  });

  test("a 429 import without a backend message uses the fixed fallback", async () => {
    scanResponse = () =>
      Response.json({
        repo: "acme/skills",
        sha: "1234567890",
        candidates: [
          {
            path: "skills/review/SKILL.md",
            name: "Review changes",
            description: "Review a change carefully.",
            sizeBytes: 120,
            alreadyImported: false,
          },
        ],
        skipped: [],
        truncated: false,
      });
    importResponse = () => new Response("limited", { status: 429 });
    await chooseRepo();
    await click(button("Scan repository", container ?? document.body));
    await click(button("Import selected", container ?? document.body));

    expect(container?.textContent).toContain("GitHub rate limit was reached. Try again later.");
  });

  test("a 413 import shows the server limit message", async () => {
    scanResponse = () =>
      Response.json({
        repo: "acme/skills",
        sha: "1234567890",
        candidates: [
          {
            path: "skills/review/SKILL.md",
            name: "Review changes",
            description: "Review a change carefully.",
            sizeBytes: 120,
            alreadyImported: false,
          },
        ],
        skipped: [],
        truncated: false,
      });
    const message =
      "Reading the selected skills from GitHub took longer than 3.5 minutes, so nothing was imported. Select fewer skills and try again.";
    importResponse = () => Response.json({ error: message }, { status: 413 });
    await chooseRepo();
    await click(button("Scan repository", container ?? document.body));
    await click(button("Import selected", container ?? document.body));

    expect(container?.textContent).toContain(message);
  });

  test("a 413 import without a backend message uses the fixed fallback", async () => {
    scanResponse = () =>
      Response.json({
        repo: "acme/skills",
        sha: "1234567890",
        candidates: [
          {
            path: "skills/review/SKILL.md",
            name: "Review changes",
            description: "Review a change carefully.",
            sizeBytes: 120,
            alreadyImported: false,
          },
        ],
        skipped: [],
        truncated: false,
      });
    importResponse = () => new Response("too large", { status: 413 });
    await chooseRepo();
    await click(button("Scan repository", container ?? document.body));
    await click(button("Import selected", container ?? document.body));

    expect(container?.textContent).toContain(
      "Too much to import at once. Select fewer skills and try again.",
    );
  });

  test("keeps a scan when the pasted value still names the same repository", async () => {
    scanResponse = () =>
      Response.json({
        repo: "pub/skills",
        sha: "1234567890",
        candidates: [
          {
            path: "skills/stable/SKILL.md",
            name: "Stable result",
            description: "Must stay visible.",
            sizeBytes: 120,
            alreadyImported: false,
          },
        ],
        skipped: [],
        truncated: false,
      });
    await typePublicRepo("github.com/pub/skills");
    await click(button("Scan repository", container ?? document.body));
    await typePublicRepo("github.com/pub/skills/");

    expect(container?.textContent).toContain("Stable result");
    expect(scanRequests).toEqual(["/api/skills/import/scan?repo=pub%2Fskills"]);
  });

  test("refreshes the library but drops per-repo state after a repository change", async () => {
    const sharedPath = "skills/shared/SKILL.md";
    scanResponse = () =>
      Response.json({
        repo: "pub/skills",
        sha: "1234567890",
        candidates: [
          {
            path: sharedPath,
            name: "Old candidate",
            description: "Old repository candidate.",
            sizeBytes: 120,
            alreadyImported: false,
          },
        ],
        skipped: [],
        truncated: false,
      });
    let resolveImport: ((response: Response) => void) | undefined;
    importResponse = () =>
      new Promise<Response>((resolve) => {
        resolveImport = resolve;
      });
    await typePublicRepo("github.com/pub/skills");
    await click(button("Scan repository", container ?? document.body));
    await click(button("Import selected", container ?? document.body));

    scanResponse = () =>
      Response.json({
        repo: "pub/other",
        sha: "0987654321",
        candidates: [
          {
            path: sharedPath,
            name: "New candidate",
            description: "New repository candidate.",
            sizeBytes: 120,
            alreadyImported: false,
          },
        ],
        skipped: [],
        truncated: false,
      });
    await typePublicRepo("github.com/pub/other");
    await click(button("Scan repository", container ?? document.body));

    resolveImport?.(
      Response.json({
        repo: "pub/skills",
        sha: "1111111111",
        results: [{ path: sharedPath, action: "created", skillId: "skill-1", version: 1 }],
      }),
    );
    await flush();

    expect(container?.textContent).toContain("New candidate");
    expect(container?.textContent).not.toContain("Imported");
    expect(importedCount).toBe(1);
  });

  test("keeps a stale import result from replacing a newer A-B-A selection", async () => {
    const sharedPath = "skills/shared/SKILL.md";
    scanResponse = () =>
      Response.json({
        repo: "pub/alpha",
        sha: "scan-alpha-1",
        candidates: [
          {
            path: sharedPath,
            name: "Alpha candidate",
            description: "Selected from alpha.",
            sizeBytes: 120,
            alreadyImported: false,
          },
        ],
        skipped: [],
        truncated: false,
      });
    let resolveFirstImport: ((response: Response) => void) | undefined;
    let importCall = 0;
    importResponse = () => {
      importCall += 1;
      if (importCall === 1) {
        return new Promise<Response>((resolve) => {
          resolveFirstImport = resolve;
        });
      }
      return Response.json({
        repo: "pub/alpha",
        sha: "import-alpha-new",
        results: [{ path: sharedPath, action: "updated", skillId: "skill-new", version: 2 }],
      });
    };

    await typePublicRepo("github.com/pub/alpha");
    await click(button("Scan repository", container ?? document.body));
    await click(button("Import selected", container ?? document.body));
    await typePublicRepo("github.com/pub/beta");
    await typePublicRepo("github.com/pub/alpha");
    await click(button("Scan repository", container ?? document.body));
    expect(button("Importing...", container ?? document.body).disabled).toBe(true);
    resolveFirstImport?.(
      Response.json({
        repo: "pub/alpha",
        sha: "import-alpha-old",
        results: [{ path: sharedPath, action: "created", skillId: "skill-old", version: 1 }],
      }),
    );
    await flush();

    expect(button("Import selected", container ?? document.body).disabled).toBe(false);
    expect(container?.textContent).not.toContain("Imported");
    await click(button("Import selected", container ?? document.body));

    expect(container?.textContent).toContain("Updated");
    expect(container?.textContent).not.toContain("Imported");
    expect(importRequests).toEqual([
      '{"repo":"pub/alpha","paths":["skills/shared/SKILL.md"]}',
      '{"repo":"pub/alpha","paths":["skills/shared/SKILL.md"]}',
    ]);
  });

  test("keeps import disabled until an older import settles after a rescan", async () => {
    const path = "skills/shared/SKILL.md";
    const scanResult = (name: string) =>
      Response.json({
        repo: "pub/skills",
        sha: name,
        candidates: [
          {
            path,
            name,
            description: "Current scan candidate.",
            sizeBytes: 120,
            alreadyImported: false,
          },
        ],
        skipped: [],
        truncated: false,
      });
    scanResponse = () => scanResult("First candidate");
    let resolveImport: ((response: Response) => void) | undefined;
    importResponse = () =>
      new Promise<Response>((resolve) => {
        resolveImport = resolve;
      });
    await typePublicRepo("github.com/pub/skills");
    await click(button("Scan repository", container ?? document.body));
    await click(button("Import selected", container ?? document.body));

    scanResponse = () => scanResult("Rescanned candidate");
    await click(button("Scan repository", container ?? document.body));
    const importButton = button("Importing...", container ?? document.body);
    expect(importButton.disabled).toBe(true);

    resolveImport?.(
      Response.json({
        repo: "pub/skills",
        sha: "old-import",
        results: [{ path, action: "created", skillId: "old", version: 1 }],
      }),
    );
    await flush();

    expect(container?.textContent).toContain("Rescanned candidate");
    expect(button("Import selected", container ?? document.body).disabled).toBe(false);
    expect(container?.textContent).not.toContain("Imported");
  });

  test("keeps the normal import label for another repository while an import runs", async () => {
    const candidate = (repo: string, name: string) =>
      Response.json({
        repo,
        sha: `${repo}-sha`,
        candidates: [
          {
            path: "skills/shared/SKILL.md",
            name,
            description: "Current scan candidate.",
            sizeBytes: 120,
            alreadyImported: false,
          },
        ],
        skipped: [],
        truncated: false,
      });
    scanResponse = () => candidate("pub/alpha", "Alpha candidate");
    let resolveImport: ((response: Response) => void) | undefined;
    importResponse = () =>
      new Promise<Response>((resolve) => {
        resolveImport = resolve;
      });

    await typePublicRepo("github.com/pub/alpha");
    await click(button("Scan repository", container ?? document.body));
    await click(button("Import selected (1)", container ?? document.body));

    await typePublicRepo("github.com/pub/beta");
    scanResponse = () => candidate("pub/beta", "Beta candidate");
    await click(button("Scan repository", container ?? document.body));

    const importButton = button("Import selected (1)", container ?? document.body);
    expect(importButton.textContent).toBe("Import selected (1)");
    expect(importButton.disabled).toBe(true);
    expect(container?.textContent).not.toContain("Importing...");

    resolveImport?.(
      Response.json({
        repo: "pub/alpha",
        sha: "alpha-import",
        results: [
          {
            path: "skills/shared/SKILL.md",
            action: "created",
            skillId: "alpha-skill",
            version: 1,
          },
        ],
      }),
    );
    await flush();
  });

  test("shows an older import failure after a same-repository rescan", async () => {
    const path = "skills/shared/SKILL.md";
    const scanResult = (name: string) =>
      Response.json({
        repo: "pub/skills",
        sha: name,
        candidates: [
          {
            path,
            name,
            description: "Current scan candidate.",
            sizeBytes: 120,
            alreadyImported: false,
          },
        ],
        skipped: [],
        truncated: false,
      });
    scanResponse = () => scanResult("First candidate");
    let rejectImport: ((reason: Error) => void) | undefined;
    importResponse = () =>
      new Promise<Response>((_resolve, reject) => {
        rejectImport = reject;
      });
    await typePublicRepo("github.com/pub/skills");
    await click(button("Scan repository", container ?? document.body));
    await click(button("Import selected", container ?? document.body));

    scanResponse = () => scanResult("Rescanned candidate");
    await click(button("Scan repository", container ?? document.body));
    rejectImport?.(new Error("network unavailable"));
    await flush();

    expect(container?.textContent).toContain("Rescanned candidate");
    expect(container?.textContent).toContain(
      "Could not import the selected skills. Try again in a moment.",
    );
    expect(button("Import selected", container ?? document.body).disabled).toBe(false);
  });

  test("does not show an old import failure after a repository switch", async () => {
    const path = "skills/shared/SKILL.md";
    scanResponse = () =>
      Response.json({
        repo: "pub/skills",
        sha: "first-scan",
        candidates: [
          {
            path,
            name: "First candidate",
            description: "Original scan candidate.",
            sizeBytes: 120,
            alreadyImported: false,
          },
        ],
        skipped: [],
        truncated: false,
      });
    let rejectImport: ((reason: Error) => void) | undefined;
    importResponse = () =>
      new Promise<Response>((_resolve, reject) => {
        rejectImport = reject;
      });
    await typePublicRepo("github.com/pub/skills");
    await click(button("Scan repository", container ?? document.body));
    await click(button("Import selected", container ?? document.body));

    await typePublicRepo("github.com/pub/other");
    rejectImport?.(new Error("network unavailable"));
    await flush();

    expect(container?.textContent).not.toContain(
      "Could not import the selected skills. Try again in a moment.",
    );
  });

  test("enables import when an older import finishes before the rescan", async () => {
    const path = "skills/shared/SKILL.md";
    scanResponse = () =>
      Response.json({
        repo: "pub/skills",
        sha: "first-scan",
        candidates: [
          {
            path,
            name: "First candidate",
            description: "Original scan candidate.",
            sizeBytes: 120,
            alreadyImported: false,
          },
        ],
        skipped: [],
        truncated: false,
      });
    let resolveImport: ((response: Response) => void) | undefined;
    importResponse = () =>
      new Promise<Response>((resolve) => {
        resolveImport = resolve;
      });
    await typePublicRepo("github.com/pub/skills");
    await click(button("Scan repository", container ?? document.body));
    await click(button("Import selected", container ?? document.body));

    let resolveRescan: ((response: Response) => void) | undefined;
    scanResponse = () =>
      new Promise<Response>((resolve) => {
        resolveRescan = resolve;
      });
    await click(button("Scan repository", container ?? document.body));
    resolveImport?.(
      Response.json({
        repo: "pub/skills",
        sha: "old-import",
        results: [{ path, action: "created", skillId: "old", version: 1 }],
      }),
    );
    await flush();
    resolveRescan?.(
      Response.json({
        repo: "pub/skills",
        sha: "second-scan",
        candidates: [
          {
            path,
            name: "Rescanned candidate",
            description: "Current scan candidate.",
            sizeBytes: 120,
            alreadyImported: false,
          },
        ],
        skipped: [],
        truncated: false,
      }),
    );
    await flush();

    expect(container?.textContent).toContain("Rescanned candidate");
    expect(button("Import selected", container ?? document.body).disabled).toBe(false);
    expect(container?.textContent).not.toContain("Imported");
  });

  test("drops a scan result when the repository changes before it arrives", async () => {
    let resolveScan: ((response: Response) => void) | undefined;
    scanResponse = () =>
      new Promise<Response>((resolve) => {
        resolveScan = resolve;
      });
    await typePublicRepo("github.com/pub/skills");
    await click(button("Scan repository", container ?? document.body));
    await typePublicRepo("github.com/other/skills");

    resolveScan?.(
      Response.json({
        repo: "Pub/Skills",
        sha: "1234567890",
        candidates: [
          {
            path: "skills/stale/SKILL.md",
            name: "Stale result",
            description: "Must not be shown.",
            sizeBytes: 120,
            alreadyImported: false,
          },
        ],
        skipped: [],
        truncated: false,
      }),
    );
    await flush();

    expect(container?.textContent).not.toContain("Stale result");
    expect(container?.textContent).not.toContain("Import selected");
  });

  test("keeps the newest scan result after selecting A then B then A", async () => {
    let resolveFirstAlpha: ((response: Response) => void) | undefined;
    let scanCall = 0;
    scanResponse = () => {
      scanCall += 1;
      if (scanCall === 1) {
        return new Promise<Response>((resolve) => {
          resolveFirstAlpha = resolve;
        });
      }
      const alpha = scanCall === 3;
      return Response.json({
        repo: alpha ? "pub/alpha" : "pub/beta",
        sha: alpha ? "scan-alpha-new" : "scan-beta",
        candidates: [
          {
            path: alpha ? "skills/alpha-new/SKILL.md" : "skills/beta/SKILL.md",
            name: alpha ? "Newest alpha result" : "Beta result",
            description: alpha ? "The current alpha scan." : "The beta scan.",
            sizeBytes: 120,
            alreadyImported: false,
          },
        ],
        skipped: [],
        truncated: false,
      });
    };

    await typePublicRepo("github.com/pub/alpha");
    await click(button("Scan repository", container ?? document.body));
    await typePublicRepo("github.com/pub/beta");
    await click(button("Scan repository", container ?? document.body));
    await typePublicRepo("github.com/pub/alpha");
    await click(button("Scan repository", container ?? document.body));

    expect(container?.textContent).toContain("Newest alpha result");
    resolveFirstAlpha?.(
      Response.json({
        repo: "pub/alpha",
        sha: "scan-alpha-old",
        candidates: [
          {
            path: "skills/alpha-old/SKILL.md",
            name: "Old alpha result",
            description: "Must not replace the current alpha scan.",
            sizeBytes: 120,
            alreadyImported: false,
          },
        ],
        skipped: [],
        truncated: false,
      }),
    );
    await flush();

    expect(container?.textContent).toContain("Newest alpha result");
    expect(container?.textContent).not.toContain("Old alpha result");
    expect(scanRequests).toEqual([
      "/api/skills/import/scan?repo=pub%2Falpha",
      "/api/skills/import/scan?repo=pub%2Fbeta",
      "/api/skills/import/scan?repo=pub%2Falpha",
    ]);
  });

  test("a network failure for a pasted repository keeps the generic scan error", async () => {
    scanResponse = () => {
      throw new Error("network unavailable");
    };
    await typePublicRepo("https://github.com/pub/skills");
    await click(button("Scan repository", container ?? document.body));

    expect(container?.textContent).toContain(
      "Could not scan pub/skills. Try again in a moment.",
    );
  });
});
