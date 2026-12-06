// Outbound scan findings are asserted on the rendered GitHub import flow. The
// real API helpers call a stubbed fetch for repository discovery, scan, and import.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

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
  outbound?: {
    hosts: string[];
    lines: { line: number; kind: "url" | "command" | "webhook"; host: string | null }[];
    truncated: boolean;
  },
  alreadyImported = false,
) {
  return {
    path,
    name,
    description: `${name} description.`,
    sizeBytes: 120,
    alreadyImported,
    ...(outbound ? { outbound } : {}),
  };
}

function checkbox(name: string): HTMLElement {
  const match = container?.querySelector<HTMLElement>(`[aria-label="Import ${name}"]`);
  if (!match) throw new Error(`no checkbox for ${name}`);
  return match;
}

function checkboxInput(name: string): HTMLInputElement {
  const match = container?.querySelector<HTMLInputElement>(
    `input[type="checkbox"][aria-label="Import ${name}"]`,
  );
  if (!match) throw new Error(`no checkbox input for ${name}`);
  return match;
}

function describedByIds(element: Element): string[] {
  return element.getAttribute("aria-describedby")?.split(/\s+/).filter(Boolean) ?? [];
}

function featureDescribedByIds(element: Element, featureIds: string[]): string[] {
  return describedByIds(element).filter((id) => featureIds.includes(id));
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

describe("GithubImportSection outbound warnings", () => {
  test("shows outbound kinds in risk order with exact plural and singular labels", async () => {
    candidates = [
      candidate("skills/mixed/SKILL.md", "Mixed skill", {
        hosts: ["api.example.com", "example.com", "hooks.slack.com"],
        lines: [
          { line: 2, kind: "url", host: "example.com" },
          { line: 3, kind: "command", host: "api.example.com" },
          { line: 4, kind: "webhook", host: "hooks.slack.com" },
          { line: 5, kind: "command", host: null },
          { line: 6, kind: "url", host: "example.com" },
          { line: 7, kind: "url", host: "example.com" },
        ],
        truncated: false,
      }),
      candidate("skills/singular/SKILL.md", "Singular skill", {
        hosts: [],
        lines: [
          { line: 2, kind: "url", host: null },
          { line: 3, kind: "command", host: null },
          { line: 4, kind: "webhook", host: null },
        ],
        truncated: false,
      }),
    ];

    await scanRepository();

    expect(
      exactText(
        "Outbound: 1 webhook, 2 network calls, 3 links. Hosts: api.example.com, hooks.slack.com, example.com.",
      ),
    ).toBeDefined();
    expect(exactText("Outbound: 1 webhook, 1 network call, 1 link.")).toBeDefined();
  });

  test("limits displayed hosts and reports the remaining host count", async () => {
    candidates = [
      candidate("skills/hosts/SKILL.md", "Host skill", {
        hosts: ["five.example", "four.example", "one.example", "three.example", "two.example"],
        lines: [{ line: 2, kind: "url", host: "one.example" }],
        truncated: false,
      }),
    ];

    await scanRepository();

    expect(
      exactText(
        "Outbound: 1 link. Hosts: five.example, four.example, one.example, and 2 more.",
      ),
    ).toBeDefined();
  });

  test("shows command hosts first even when the backend sorts them last", async () => {
    candidates = [
      candidate("skills/host-order/SKILL.md", "Host order skill", {
        hosts: ["a.example", "b.example", "z-command.example"],
        lines: [
          { line: 2, kind: "url", host: "a.example" },
          { line: 3, kind: "command", host: "z-command.example" },
        ],
        truncated: false,
      }),
    ];

    await scanRepository();

    expect(
      exactText(
        "Outbound: 1 network call, 1 link. Hosts: z-command.example, a.example, b.example.",
      ),
    ).toBeDefined();
  });

  test("marks truncated outbound counts as minimums", async () => {
    candidates = [
      candidate("skills/truncated/SKILL.md", "Truncated skill", {
        hosts: [
          "api.example",
          "docs.example",
          "five.example",
          "four.example",
          "hooks.example",
        ],
        lines: [
          { line: 2, kind: "webhook", host: "hooks.example" },
          { line: 3, kind: "command", host: null },
          { line: 4, kind: "url", host: "hooks.example" },
        ],
        truncated: true,
      }),
    ];

    await scanRepository();

    expect(
      exactText(
        "Outbound: at least 1 webhook, at least 1 network call, at least 1 link. Hosts: hooks.example, api.example, docs.example, and at least 2 more.",
      ),
    ).toBeDefined();
  });

  test("shows no outbound caption for old backends or empty findings", async () => {
    candidates = [
      candidate("skills/old/SKILL.md", "Old backend skill"),
      candidate("skills/empty/SKILL.md", "Empty skill", {
        hosts: ["unused.example"],
        lines: [],
        truncated: false,
      }),
    ];

    await scanRepository();

    expect(container?.textContent).not.toContain("Outbound:");
  });

  test("ignores unknown outbound kinds and hides captions with no known findings", async () => {
    candidates = [
      candidate("skills/unknown/SKILL.md", "Unknown finding skill", {
        hosts: ["mail.example"],
        lines: [{ line: 2, kind: "email" as never, host: "mail.example" }],
        truncated: false,
      }),
    ];

    await scanRepository();

    expect(container?.textContent).not.toContain("Outbound:");
  });

  test("uses informational color for links and warning color for execution risks", async () => {
    candidates = [
      candidate("skills/link/SKILL.md", "Link skill", {
        hosts: ["docs.example"],
        lines: [{ line: 2, kind: "url", host: "docs.example" }],
        truncated: false,
      }),
      candidate("skills/command/SKILL.md", "Command skill", {
        hosts: ["api.example"],
        lines: [{ line: 2, kind: "command", host: "api.example" }],
        truncated: false,
      }),
    ];

    await scanRepository();

    expect(exactText("Outbound: 1 link. Hosts: docs.example.")?.className).toContain(
      "text-text-tertiary",
    );
    expect(exactText("Outbound: 1 network call. Hosts: api.example.")?.className).toContain(
      "text-status-yellow-text",
    );
    expect(exactText("Outbound: 1 link. Hosts: docs.example.")?.className).toContain(
      "break-words",
    );
  });

  test("warns for a selected truncated link-only scan", async () => {
    candidates = [
      candidate("skills/truncated-link/SKILL.md", "Truncated link skill", {
        hosts: ["docs.example"],
        lines: [{ line: 2, kind: "url", host: "docs.example" }],
        truncated: true,
      }),
    ];

    await scanRepository();

    expect(
      exactText("Outbound: at least 1 link. Hosts: docs.example.")?.className,
    ).toContain("text-status-yellow-text");
    expect(
      exactText("1 selected skill may send data out. Check it before importing."),
    ).toBeDefined();
  });

  test("tracks selected execution risks without blocking import", async () => {
    candidates = [
      candidate("skills/webhook/SKILL.md", "Webhook skill", {
        hosts: ["hooks.example"],
        lines: [{ line: 2, kind: "webhook", host: "hooks.example" }],
        truncated: false,
      }),
      candidate("skills/command/SKILL.md", "Command skill", {
        hosts: [],
        lines: [{ line: 2, kind: "command", host: null }],
        truncated: false,
      }),
      candidate("skills/link/SKILL.md", "Link skill", {
        hosts: ["docs.example"],
        lines: [{ line: 2, kind: "url", host: "docs.example" }],
        truncated: false,
      }),
    ];
    await scanRepository();

    const importWarning = exactText(
      "2 selected skills may send data out. Check them before importing.",
    );
    if (!importWarning) throw new Error("selected outbound warning not found");
    expect(importWarning.className).toContain("text-status-yellow-text");
    expect(
      Boolean(
        importWarning.compareDocumentPosition(button("Import selected (3)")) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ),
    ).toBe(true);

    await click(checkbox("Webhook skill"));
    expect(
      exactText(
        "1 selected skill may send data out. Check it before importing.",
      ),
    ).toBeDefined();

    await click(checkbox("Command skill"));
    expect(container?.textContent).not.toContain("selected skill may send data out");

    await click(checkbox("Webhook skill"));
    await click(button("Import selected (2)"));

    expect(importRequests).toEqual([
      '{"repo":"acme/skills","paths":["skills/link/SKILL.md","skills/webhook/SKILL.md"]}',
    ]);
  });

  test("announces a pre-selected new risky skill through the existing status node", async () => {
    const status = container?.querySelector<HTMLElement>('[role="status"]');
    if (!status) throw new Error("selected outbound status not found before scan");
    expect(status.textContent).toBe("");

    candidates = [
      candidate("skills/webhook/SKILL.md", "Webhook skill", {
        hosts: ["hooks.example"],
        lines: [{ line: 2, kind: "webhook", host: "hooks.example" }],
        truncated: false,
      }),
    ];
    await scanRepository();

    expect(container?.querySelector('[role="status"]')).toBe(status);
    expect(status.textContent).toBe(
      "1 selected skill may send data out. Check it before importing.",
    );
    expect(status.className).toContain("text-status-yellow-text");
    expect(status.nextElementSibling?.contains(button("Import selected (1)"))).toBe(true);
  });

  test("announces selected risks and describes the affected controls", async () => {
    candidates = [
      candidate(
        "skills/webhook/SKILL.md",
        "Webhook skill",
        {
          hosts: ["hooks.example"],
          lines: [{ line: 2, kind: "webhook", host: "hooks.example" }],
          truncated: false,
        },
        true,
      ),
      candidate("skills/link/SKILL.md", "Link skill", {
        hosts: ["docs.example"],
        lines: [{ line: 2, kind: "url", host: "docs.example" }],
        truncated: false,
      }),
      candidate("skills/plain/SKILL.md", "Plain skill", undefined, true),
    ];
    await scanRepository();

    const status = container?.querySelector<HTMLElement>('[role="status"]');
    if (!status) throw new Error("selected outbound status not found");
    const webhookCaption = exactText("Outbound: 1 webhook. Hosts: hooks.example.");
    const linkCaption = exactText("Outbound: 1 link. Hosts: docs.example.");
    if (!webhookCaption || !linkCaption) throw new Error("outbound caption not found");
    const featureIds = [webhookCaption.id, linkCaption.id, status.id];
    expect(status.textContent).toBe("");
    expect(describedByIds(button("Import selected (1)")).includes(status.id)).toBe(false);
    expect(featureDescribedByIds(checkboxInput("Webhook skill"), featureIds)).toEqual([
      webhookCaption.id,
    ]);
    expect(featureDescribedByIds(checkboxInput("Link skill"), featureIds)).toEqual([
      linkCaption.id,
    ]);
    expect(featureDescribedByIds(checkboxInput("Plain skill"), featureIds)).toEqual([]);

    await click(checkbox("Webhook skill"));

    const warning = "1 selected skill may send data out. Check it before importing.";
    expect(container?.querySelector('[role="status"]')).toBe(status);
    expect(status.textContent).toBe(warning);
    expect(status.className).toContain("text-status-yellow-text");
    expect(status.id).not.toBe("");
    expect(button("Import selected (2)").getAttribute("aria-describedby")).toBe(status.id);
    expect(featureDescribedByIds(checkboxInput("Webhook skill"), featureIds)).toEqual([
      webhookCaption.id,
      status.id,
    ]);
    expect(featureDescribedByIds(checkboxInput("Link skill"), featureIds)).toEqual([
      linkCaption.id,
    ]);
    expect(featureDescribedByIds(checkboxInput("Plain skill"), featureIds)).toEqual([]);

    await click(checkbox("Webhook skill"));

    expect(container?.querySelector('[role="status"]')).toBe(status);
    expect(status.textContent).toBe("");
    expect(describedByIds(button("Import selected (1)")).includes(status.id)).toBe(false);
    expect(featureDescribedByIds(checkboxInput("Webhook skill"), featureIds)).toEqual([
      webhookCaption.id,
    ]);
    expect(featureDescribedByIds(checkboxInput("Link skill"), featureIds)).toEqual([
      linkCaption.id,
    ]);
    expect(featureDescribedByIds(checkboxInput("Plain skill"), featureIds)).toEqual([]);
  });
});
