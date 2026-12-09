import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  AppRouterContext,
  type AppRouterInstance,
} from "next/dist/shared/lib/app-router-context.shared-runtime";
import { parsePublicSkillRef } from "@/app/(library)/skills/public-repo-ref";

if (typeof window === "undefined") GlobalRegistrator.register({ url: "http://localhost:3000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { act, createElement, Fragment, useLayoutEffect } = await import("react");
const { createRoot } = await import("react-dom/client");
const { UseSkillClient } = await import("./use-skill-client");

const originalFetch = globalThis.fetch;
let container: HTMLElement;
let root: ReturnType<typeof createRoot>;
let replacements: string[];
let importBodies: string[];
let scanResponse: (repo: string) => Response | Promise<Response>;
let importResponse: () => Response | Promise<Response>;

const candidate = (
  path: string,
  name = "Review changes",
  outbound?: {
    hosts: string[];
    lines: { line: number; kind: "url" | "command" | "webhook"; host: string | null }[];
    truncated: boolean;
  },
  allowedTools?: string[] | null,
  allowedToolsTruncated?: boolean,
  files?: string[],
  filesTruncated?: boolean,
) => ({
  path,
  name,
  description: "Review a change carefully.",
  sizeBytes: 1536,
  alreadyImported: false,
  ...(outbound ? { outbound } : {}),
  ...(allowedTools !== undefined ? { allowedTools } : {}),
  ...(allowedToolsTruncated !== undefined ? { allowedToolsTruncated } : {}),
  ...(files !== undefined ? { files } : {}),
  ...(filesTruncated !== undefined ? { filesTruncated } : {}),
});

const scan = (...candidates: ReturnType<typeof candidate>[]) =>
  Response.json({
    repo: "acme/skills",
    sha: "1234567890",
    candidates,
    skipped: [],
    truncated: false,
  });

const scanWith = ({
  repo = "acme/skills",
  candidates = [],
  skipped = [],
  truncated = false,
}: {
  repo?: string;
  candidates?: ReturnType<typeof candidate>[];
  skipped?: { path: string; sizeBytes: number; reason: "too_large" }[];
  truncated?: boolean;
}) => Response.json({ repo, sha: "1234567890", candidates, skipped, truncated });

const router = () =>
  ({
    replace(path: string) {
      replacements.push(path);
    },
    push() {},
    refresh() {},
    back() {},
    forward() {},
    prefetch() {},
  }) as unknown as AppRouterInstance;

function LayoutProbe({ onLayout }: { onLayout: () => void }) {
  useLayoutEffect(() => {
    onLayout();
  }, [onLayout]);
  return null;
}

function clientTree(
  skillRef: { repo: string; linkedPath: string[] | null } | null,
  onLayout?: () => void,
) {
  return createElement(
    AppRouterContext.Provider,
    { value: router() },
    createElement(
      Fragment,
      null,
      createElement(UseSkillClient, {
        skillRef,
        navigation: { replace: (path) => replacements.push(path) },
      }),
      onLayout ? createElement(LayoutProbe, { onLayout }) : null,
    ),
  );
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function render(skillRef: { repo: string; linkedPath: string[] | null } | null) {
  await act(async () => {
    root.render(clientTree(skillRef));
  });
  await flush();
}

async function renderBeforePassiveEffects(
  tree: ReturnType<typeof createElement> | null,
  onLayout: () => void,
) {
  let markCommitted: (() => void) | undefined;
  const committed = new Promise<void>((resolve) => {
    markCommitted = resolve;
  });
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  try {
    root.render(
      createElement(
        Fragment,
        null,
        tree,
        createElement(LayoutProbe, {
          onLayout: () => {
            onLayout();
            markCommitted?.();
          },
        }),
      ),
    );
    await committed;
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  } finally {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  }
}

async function click(label: string) {
  const element = Array.from(container.querySelectorAll<HTMLElement>("button, a, label")).find(
    (item) => (item.textContent ?? "").includes(label),
  );
  if (!element) throw new Error(`no control labelled ${label}`);
  await act(async () => {
    element.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  });
  await flush();
  return element;
}

beforeEach(() => {
  replacements = [];
  importBodies = [];
  scanResponse = () => scan();
  importResponse = () => new Response("unavailable", { status: 500 });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (path.startsWith("/api/skills/import/scan?")) {
      const repo = new URL(path, "http://localhost").searchParams.get("repo") ?? "";
      return scanResponse(repo);
    }
    if (path === "/api/skills/import" && init?.method === "POST") {
      importBodies.push(String(init.body));
      return importResponse();
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  await act(async () => root.unmount());
  container.remove();
});

describe("UseSkillClient", () => {
  test("a folder link picks the exact folder candidate and shows its preview", async () => {
    scanResponse = () =>
      scan(candidate("skills/other/SKILL.md", "Other skill"), candidate("skills/review/skill.MD"));
    await render({ repo: "acme/skills", linkedPath: ["main", "skills", "review"] });

    expect(container.textContent).toContain("Review changes");
    expect(container.textContent).toContain("skills/review/skill.MD");
    expect(container.textContent).toContain("1.5 KB");
    expect(container.textContent).toContain(
      "Only SKILL.md is imported today. Bundled files are not included.",
    );
    expect(container.textContent).toContain("Imported from the default branch.");
    expect(container.textContent).not.toContain("Other skill");
  });

  test("/tree/main/missing/skills/review does not resolve an unrelated folder suffix", async () => {
    scanResponse = () =>
      scan(candidate("skills/other/SKILL.md", "Other skill"), candidate("skills/review/SKILL.md"));
    await render({
      repo: "acme/skills",
      linkedPath: ["main", "missing", "skills", "review"],
    });

    expect(container.textContent).toContain(
      "No SKILL.md file found in missing/skills/review. Only the default branch is read.",
    );
    expect(container.textContent).not.toContain("Skill preview");
    expect(container.textContent).not.toContain("Choose a skill");
  });

  test("/tree/release/1.0/skills/review treats release as the complete ref", async () => {
    scanResponse = () => scan(candidate("skills/review/SKILL.md"));
    await render({
      repo: "acme/skills",
      linkedPath: ["release", "1.0", "skills", "review"],
    });

    expect(container.textContent).toContain(
      "No SKILL.md file found in 1.0/skills/review. Only the default branch is read.",
    );
    expect(container.textContent).not.toContain("Skill preview");
    expect(container.textContent).not.toContain("Choose a skill");
  });

  test("a slash branch link reads the rest of the path as a default-branch folder", async () => {
    scanResponse = () =>
      scan(
        candidate("1.0/skills/review/SKILL.md", "Collision skill"),
        candidate("skills/review/SKILL.md", "Review skill"),
      );
    await render({
      repo: "acme/skills",
      linkedPath: ["release", "1.0", "skills", "review"],
    });

    expect(container.textContent).toContain("Collision skill");
    expect(container.textContent).toContain("Imported from the default branch.");
    expect(container.textContent).not.toContain("Review skill");
  });

  test("/tree/release/1.0 does not fall back to a root SKILL.md", async () => {
    scanResponse = () => scan(candidate("SKILL.md", "Root skill"));
    await render({ repo: "acme/skills", linkedPath: ["release", "1.0"] });

    expect(container.textContent).toContain(
      "No SKILL.md file found in 1.0. Only the default branch is read.",
    );
    expect(container.textContent).not.toContain("Root skill");
  });

  test("/blob/release/1.0/SKILL.md does not fall back to a root SKILL.md", async () => {
    scanResponse = () => scan(candidate("SKILL.md", "Root skill"));
    const skillRef = parsePublicSkillRef(
      "https://github.com/acme/skills/blob/release/1.0/SKILL.md",
    );
    expect(skillRef).not.toBeNull();
    if (!skillRef) throw new Error("expected a public skill reference");
    await render(skillRef);

    expect(container.textContent).toContain(
      "No SKILL.md file found in 1.0. Only the default branch is read.",
    );
    expect(container.textContent).not.toContain("Root skill");
  });

  test("a linked folder containing several nested skills shows a chooser", async () => {
    scanResponse = () =>
      scan(
        candidate("skills/a/SKILL.md", "Skill A"),
        candidate("skills/b/SKILL.md", "Skill B"),
        candidate("other/SKILL.md", "Other skill"),
      );
    await render({ repo: "acme/skills", linkedPath: ["main", "skills"] });

    expect(container.textContent).toContain("Choose a skill");
    expect(container.textContent).toContain(
      "This folder contains several skills. Choose one to preview.",
    );
    expect(container.querySelectorAll("h1")).toHaveLength(1);
    expect(container.textContent).toContain("Skill A (skills/a/SKILL.md)");
    expect(container.textContent).toContain("Skill B (skills/b/SKILL.md)");
    expect(container.textContent).not.toContain("Other skill");
  });

  test("an oversized linked SKILL.md says it exceeded the size cap", async () => {
    scanResponse = () =>
      scanWith({
        candidates: [candidate("skills/review/nested/SKILL.md", "Nested skill")],
        skipped: [
          { path: "skills/review/SKILL.md", sizeBytes: 1_048_577, reason: "too_large" },
        ],
      });
    await render({ repo: "acme/skills", linkedPath: ["main", "skills", "review"] });

    expect(container.textContent).toContain(
      "The SKILL.md file in skills/review was skipped for exceeding the size cap.",
    );
    expect(container.textContent).not.toContain("No SKILL.md file found");
    expect(container.textContent).not.toContain("Nested skill");
  });

  test("a truncated scan says the linked skill may not have been listed", async () => {
    scanResponse = () =>
      scanWith({
        candidates: [candidate("skills/review/examples/SKILL.md", "Nested skill")],
        truncated: true,
      });
    await render({ repo: "acme/skills", linkedPath: ["main", "skills", "review"] });

    expect(container.textContent).toContain(
      "The repository listing was truncated; the skill may exist but could not be listed.",
    );
    expect(container.textContent).not.toContain("No SKILL.md file found");
    expect(container.textContent).not.toContain("Nested skill");
    expect(container.textContent).not.toContain("Skill preview");
  });

  test("a tree link to the repository root still names the default branch", async () => {
    scanResponse = () => scan(candidate("SKILL.md", "Root skill"));
    await render({ repo: "acme/skills", linkedPath: ["dev"] });

    expect(container.textContent).toContain("Root skill");
    expect(container.textContent).toContain("Imported from the default branch.");
  });

  test("a tree link containing only a ref shows the repository chooser", async () => {
    scanResponse = () =>
      scan(candidate("skills/a/SKILL.md", "Skill A"), candidate("skills/b/SKILL.md", "Skill B"));
    await render({ repo: "acme/skills", linkedPath: ["dev"] });

    expect(container.textContent).toContain("Choose a skill");
    expect(container.textContent).toContain(
      "This repository contains several skills. Choose one to preview.",
    );
    expect(container.textContent).toContain("Skill A (skills/a/SKILL.md)");
    expect(container.textContent).toContain("Skill B (skills/b/SKILL.md)");
  });

  test("a tree link containing only a ref reports a skipped root skill", async () => {
    scanResponse = () =>
      scanWith({
        candidates: [candidate("skills/nested/SKILL.md", "Nested skill")],
        skipped: [{ path: "SKILL.md", sizeBytes: 1_048_577, reason: "too_large" }],
      });
    await render({ repo: "acme/skills", linkedPath: ["dev"] });

    expect(container.textContent).toContain(
      "The SKILL.md file in the repository root was skipped for exceeding the size cap.",
    );
    expect(container.textContent).not.toContain("Choose a skill");
  });

  test("a missing linked folder says only the default branch is read", async () => {
    scanResponse = () =>
      scan(candidate("SKILL.md", "Root skill"), candidate("skills/a/SKILL.md", "Skill A"));
    await render({ repo: "acme/skills", linkedPath: ["main", "skills", "missing"] });

    expect(container.textContent).toContain(
      "No SKILL.md file found in skills/missing. Only the default branch is read.",
    );
    expect(container.textContent).not.toContain("Choose a skill");
    expect(container.textContent).not.toContain("Root skill");
  });

  test("a repository with one candidate shows its preview", async () => {
    scanResponse = () => scan(candidate("SKILL.md", "Root skill"));
    await render({ repo: "acme/skills", linkedPath: null });

    expect(container.textContent).toContain("Root skill");
    expect(container.textContent).toContain("SKILL.md");
    expect(container.textContent).not.toContain("Imported from the default branch.");
    expect(container.textContent).not.toContain("Outbound:");
    expect(container.textContent).not.toContain(
      "This skill may send data out. Check it before you use it.",
    );
    const useButton = Array.from(container.querySelectorAll("button")).find(
      (item) => item.textContent === "Use this skill",
    );
    expect(useButton?.hasAttribute("aria-describedby")).toBe(false);
  });

  test("the preview lists requested tools", async () => {
    scanResponse = () => scan(candidate("SKILL.md", "Review changes", undefined, ["Read", "Grep"]));
    await render({ repo: "acme/skills", linkedPath: null });

    const tools = Array.from(container.querySelectorAll("dt")).find(
      (item) => item.textContent === "Tools",
    )?.nextElementSibling;
    expect(tools?.textContent).toBe("Read, Grep");
    expect(tools?.classList.contains("min-w-0")).toBe(true);
    expect(tools?.classList.contains("break-all")).toBe(true);
  });

  test("the preview announces that a truncated tool list has more entries", async () => {
    scanResponse = () =>
      scan(candidate("SKILL.md", "Review changes", undefined, ["Read", "Grep"], true));
    await render({ repo: "acme/skills", linkedPath: null });

    const tools = Array.from(container.querySelectorAll("dt")).find(
      (item) => item.textContent === "Tools",
    )?.nextElementSibling;
    expect(tools?.textContent).toBe("Read, Grep and more");
  });

  test("the preview says when no tools are requested", async () => {
    scanResponse = () => scan(candidate("SKILL.md", "Review changes", undefined, []));
    await render({ repo: "acme/skills", linkedPath: null });

    const tools = Array.from(container.querySelectorAll("dt")).find(
      (item) => item.textContent === "Tools",
    )?.nextElementSibling;
    expect(tools?.textContent).toBe("None requested");
    expect(tools?.classList.contains("text-text-tertiary")).toBe(true);
  });

  test("the preview says when allowed-tools is not listed", async () => {
    scanResponse = () => scan(candidate("SKILL.md", "Review changes", undefined, null));
    await render({ repo: "acme/skills", linkedPath: null });

    const tools = Array.from(container.querySelectorAll("dt")).find(
      (item) => item.textContent === "Tools",
    )?.nextElementSibling;
    expect(tools?.textContent).toBe("Not listed in SKILL.md");
    expect(tools?.classList.contains("text-text-tertiary")).toBe(true);
  });

  test("an older scan response does not show a Tools row", async () => {
    scanResponse = () => scan(candidate("SKILL.md"));
    await render({ repo: "acme/skills", linkedPath: null });

    expect(Array.from(container.querySelectorAll("dt")).some((item) => item.textContent === "Tools")).toBe(false);
  });

  test("the preview lists skill files and their count", async () => {
    scanResponse = () =>
      scan(
        candidate("SKILL.md", "Review changes", undefined, undefined, undefined, [
          "SKILL.md",
          "scripts/run.sh",
        ]),
      );
    await render({ repo: "acme/skills", linkedPath: null });

    const filesLabel = Array.from(container.querySelectorAll("dt")).find(
      (item) => item.textContent === "Files (2)",
    );
    const files = filesLabel?.nextElementSibling;
    expect(files?.textContent).toBe("SKILL.md, scripts/run.sh");
    expect(files?.classList.contains("min-w-0")).toBe(true);
    expect(files?.classList.contains("break-all")).toBe(true);
  });

  test("the preview shows every returned skill file", async () => {
    scanResponse = () =>
      scan(
        candidate("SKILL.md", "Review changes", undefined, undefined, undefined, [
          "SKILL.md",
          "scripts/run.sh",
          "references/one.md",
          "references/two.md",
          "README.md",
        ]),
      );
    await render({ repo: "acme/skills", linkedPath: null });

    const files = Array.from(container.querySelectorAll("dt")).find(
      (item) => item.textContent === "Files (5)",
    )?.nextElementSibling;
    expect(files?.textContent).toBe(
      "SKILL.md, scripts/run.sh, references/one.md, references/two.md, README.md",
    );
  });

  test("the preview says when the skill file list is truncated", async () => {
    scanResponse = () =>
      scan(
        candidate(
          "SKILL.md",
          "Review changes",
          undefined,
          undefined,
          undefined,
          ["SKILL.md", "scripts/run.sh", "references/one.md", "README.md"],
          true,
        ),
      );
    await render({ repo: "acme/skills", linkedPath: null });

    const files = Array.from(container.querySelectorAll("dt")).find(
      (item) => item.textContent === "Files (4+)",
    )?.nextElementSibling;
    expect(files?.textContent).toBe(
      "SKILL.md, scripts/run.sh, references/one.md, README.md and more",
    );
  });

  test("an older scan response does not show a Files row", async () => {
    scanResponse = () => scan(candidate("SKILL.md"));
    await render({ repo: "acme/skills", linkedPath: null });

    expect(
      Array.from(container.querySelectorAll("dt")).some((item) =>
        item.textContent?.startsWith("Files"),
      ),
    ).toBe(false);
  });

  test("a webhook and link show the outbound caption and warning before Use", async () => {
    scanResponse = () =>
      scan(
        candidate("SKILL.md", "Notify the team", {
          hosts: ["docs.example.com", "hooks.slack.com"],
          lines: [
            { line: 8, kind: "webhook", host: "hooks.slack.com" },
            { line: 12, kind: "url", host: "docs.example.com" },
          ],
          truncated: false,
        }),
      );
    await render({ repo: "acme/skills", linkedPath: null });

    const caption = Array.from(container.querySelectorAll<HTMLElement>("dd")).find(
      (item) =>
        item.textContent ===
        "Outbound: 1 webhook, 1 link. Hosts: hooks.slack.com, docs.example.com.",
    );
    const warning = Array.from(container.querySelectorAll<HTMLElement>("p")).find(
      (item) =>
        item.textContent === "This skill may send data out. Check it before you use it." &&
        item.classList.contains("text-status-yellow-text"),
    );
    const useButton = Array.from(container.querySelectorAll("button")).find(
      (item) => item.textContent === "Use this skill",
    );

    expect(caption?.classList.contains("text-caption-1-regular")).toBe(true);
    expect(caption?.classList.contains("text-status-yellow-text")).toBe(true);
    expect(caption?.classList.contains("break-words")).toBe(true);
    expect(warning?.classList.contains("text-status-yellow-text")).toBe(true);
    if (!caption || !warning || !useButton) {
      throw new Error("expected outbound caption, warning, and Use button");
    }
    expect(caption.id).not.toBe("");
    expect(warning.id).not.toBe("");
    expect(warning.hasAttribute("role")).toBe(false);
    expect(useButton.getAttribute("aria-describedby")).toBe(`${caption.id} ${warning.id}`);
    expect(warning.compareDocumentPosition(useButton) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(container.querySelectorAll('[role="status"], [role="alert"], [aria-live]')).toHaveLength(
      2,
    );
  });

  test("the outbound warning status exists before a one-skill scan and updates in place", async () => {
    let resolveScan: ((response: Response) => void) | undefined;
    scanResponse = () =>
      new Promise<Response>((resolve) => {
        resolveScan = resolve;
      });
    await render({ repo: "acme/skills", linkedPath: null });

    const liveRegions = container.querySelectorAll<HTMLElement>('[role="status"]');
    expect(liveRegions).toHaveLength(2);
    const scanStatus = liveRegions[0];
    const warningStatus = liveRegions[1];
    expect(scanStatus?.textContent).toBe("Scanning repository...");
    expect(warningStatus?.textContent).toBe("");
    expect(warningStatus?.classList.contains("sr-only")).toBe(true);

    await act(async () =>
      resolveScan?.(
        scan(
          candidate("SKILL.md", "Notify skill", {
            hosts: ["hooks.example.com"],
            lines: [{ line: 8, kind: "webhook", host: "hooks.example.com" }],
            truncated: false,
          }),
        ),
      ),
    );
    await flush();

    expect(container.querySelectorAll('[role="status"]')[1]).toBe(warningStatus);
    expect(warningStatus?.textContent).toBe(
      "Notify skill may send data out. Check it before you use it.",
    );
    expect(scanStatus?.textContent).toBe("Found 1 skill");
  });

  test("the outbound warning status stays mounted and follows chooser selection", async () => {
    scanResponse = () =>
      scan(
        candidate("skills/notify/SKILL.md", "Notify skill", {
          hosts: ["hooks.example.com"],
          lines: [{ line: 8, kind: "webhook", host: "hooks.example.com" }],
          truncated: false,
        }),
        candidate("skills/safe/SKILL.md", "Safe skill"),
      );
    await render({ repo: "acme/skills", linkedPath: null });

    const liveRegions = container.querySelectorAll<HTMLElement>('[role="status"]');
    const scanStatus = liveRegions[0];
    const warningStatus = liveRegions[1];
    if (!scanStatus || !warningStatus) throw new Error("expected two status regions");
    expect(warningStatus.textContent).toBe("");
    expect(scanStatus.textContent).toBe("Found 2 skills");

    await click("Notify skill");

    expect(container.querySelectorAll('[role="status"]')[1]).toBe(warningStatus);
    expect(warningStatus.textContent).toBe(
      "Notify skill may send data out. Check it before you use it.",
    );
    expect(scanStatus.textContent).toBe("Found 2 skills");
    const visibleWarning = Array.from(container.querySelectorAll<HTMLElement>("p")).find(
      (item) => item.classList.contains("text-status-yellow-text"),
    );
    const useButton = Array.from(container.querySelectorAll("button")).find(
      (item) => item.textContent === "Use this skill",
    );
    if (!visibleWarning || !useButton) {
      throw new Error("expected a visible outbound warning and Use button");
    }
    expect(useButton.getAttribute("aria-describedby")?.split(" ")).toContain(
      visibleWarning.id,
    );
    expect(useButton.getAttribute("aria-describedby")?.split(" ")).not.toContain(
      warningStatus.id,
    );

    await click("Safe skill");

    expect(container.querySelectorAll('[role="status"]')[1]).toBe(warningStatus);
    expect(warningStatus.textContent).toBe("");
    expect(useButton.hasAttribute("aria-describedby")).toBe(false);
    expect(scanStatus.textContent).toBe("Found 2 skills");

    await click("Notify skill");

    expect(container.querySelectorAll('[role="status"]')[1]).toBe(warningStatus);
    expect(warningStatus.textContent).toBe(
      "Notify skill may send data out. Check it before you use it.",
    );
    expect(scanStatus.textContent).toBe("Found 2 skills");
  });

  test("switching between outbound skills announces the selected skill", async () => {
    const outbound = {
      hosts: ["hooks.example.com"],
      lines: [{ line: 8, kind: "webhook" as const, host: "hooks.example.com" }],
      truncated: false,
    };
    scanResponse = () =>
      scan(
        candidate("skills/deploy/SKILL.md", "Deploy helper", outbound),
        candidate("skills/notify/SKILL.md", "Notify helper", outbound),
      );
    await render({ repo: "acme/skills", linkedPath: null });

    const liveRegions = container.querySelectorAll<HTMLElement>('[role="status"]');
    const scanStatus = liveRegions[0];
    const warningStatus = liveRegions[1];
    if (!scanStatus || !warningStatus) throw new Error("expected two status regions");
    const scanAnnouncement = scanStatus.textContent;

    await click("Deploy helper");

    expect(container.querySelectorAll('[role="status"]')[1]).toBe(warningStatus);
    expect(warningStatus.textContent).toBe(
      "Deploy helper may send data out. Check it before you use it.",
    );
    expect(scanStatus.textContent).toBe(scanAnnouncement);

    await click("Notify helper");

    expect(container.querySelectorAll('[role="status"]')[1]).toBe(warningStatus);
    expect(warningStatus.textContent).toBe(
      "Notify helper may send data out. Check it before you use it.",
    );
    expect(scanStatus.textContent).toBe(scanAnnouncement);
  });

  test("switching between outbound skills with the same name announces the path", async () => {
    const outbound = {
      hosts: ["hooks.example.com"],
      lines: [{ line: 8, kind: "webhook" as const, host: "hooks.example.com" }],
      truncated: false,
    };
    scanResponse = () =>
      scan(
        candidate("tools/deploy/SKILL.md", "Deploy helper", outbound),
        candidate("skills/deploy/SKILL.md", "Deploy helper", outbound),
      );
    await render({ repo: "acme/skills", linkedPath: null });

    const liveRegions = container.querySelectorAll<HTMLElement>('[role="status"]');
    const scanStatus = liveRegions[0];
    const warningStatus = liveRegions[1];
    if (!scanStatus || !warningStatus) throw new Error("expected two status regions");
    const scanAnnouncement = scanStatus.textContent;

    await click("tools/deploy/SKILL.md");

    expect(warningStatus.textContent).toBe(
      "Deploy helper (tools/deploy/SKILL.md) may send data out. Check it before you use it.",
    );

    await click("skills/deploy/SKILL.md");

    expect(container.querySelectorAll('[role="status"]')[1]).toBe(warningStatus);
    expect(warningStatus.textContent).toBe(
      "Deploy helper (skills/deploy/SKILL.md) may send data out. Check it before you use it.",
    );
    expect(scanStatus.textContent).toBe(scanAnnouncement);
  });

  test("an outbound host containing markup renders as plain text", async () => {
    const hostileHost = '<img src=x onerror=alert(1)>';
    scanResponse = () =>
      scan(
        candidate("SKILL.md", "Hostile host", {
          hosts: [hostileHost],
          lines: [{ line: 8, kind: "webhook", host: hostileHost }],
          truncated: false,
        }),
      );
    await render({ repo: "acme/skills", linkedPath: null });

    expect(container.textContent).toContain(`Hosts: ${hostileHost}.`);
    expect(container.querySelector("img")).toBeNull();
  });

  test("a truncated outbound summary keeps the existing at-least formatting", async () => {
    scanResponse = () =>
      scan(
        candidate("SKILL.md", "Truncated scan", {
          hosts: ["hooks.example.com"],
          lines: [{ line: 8, kind: "webhook", host: "hooks.example.com" }],
          truncated: true,
        }),
      );
    await render({ repo: "acme/skills", linkedPath: null });

    expect(container.textContent).toContain(
      "Outbound: at least 1 webhook. Hosts: hooks.example.com.",
    );
    expect(container.textContent).toContain(
      "This skill may send data out. Check it before you use it.",
    );
  });

  test("a link-only candidate shows a tertiary caption without a warning", async () => {
    scanResponse = () =>
      scan(
        candidate("SKILL.md", "Read the docs", {
          hosts: ["docs.example.com"],
          lines: [{ line: 12, kind: "url", host: "docs.example.com" }],
          truncated: false,
        }),
      );
    await render({ repo: "acme/skills", linkedPath: null });

    const caption = Array.from(container.querySelectorAll<HTMLElement>("dd")).find(
      (item) => item.textContent === "Outbound: 1 link. Hosts: docs.example.com.",
    );
    expect(caption?.classList.contains("text-text-tertiary")).toBe(true);
    expect(caption?.classList.contains("text-status-yellow-text")).toBe(false);
    const useButton = Array.from(container.querySelectorAll("button")).find(
      (item) => item.textContent === "Use this skill",
    );
    if (!caption || !useButton) throw new Error("expected outbound caption and Use button");
    expect(caption.id).not.toBe("");
    expect(useButton.getAttribute("aria-describedby")).toBe(caption.id);
    expect(container.textContent).not.toContain(
      "This skill may send data out. Check it before you use it.",
    );
  });

  test("an already imported skill explains that Use updates the library copy", async () => {
    scanResponse = () =>
      scan({ ...candidate("SKILL.md", "Root skill"), alreadyImported: true });
    await render({ repo: "acme/skills", linkedPath: null });

    expect(container.textContent).toContain("Already in your library");
    expect(container.textContent).toContain(
      "Using it updates your library copy to the latest version on GitHub.",
    );
  });

  test("a repository with several candidates shows a chooser", async () => {
    scanResponse = () =>
      scan(candidate("skills/a/SKILL.md", "Skill A"), candidate("skills/b/SKILL.md", "Skill B"));
    await render({ repo: "acme/skills", linkedPath: null });

    expect(container.textContent).toContain("Choose a skill");
    expect(container.textContent).toContain("Skill A (skills/a/SKILL.md)");
    expect(container.textContent).toContain("Skill B (skills/b/SKILL.md)");
    expect(container.textContent).not.toContain("Only SKILL.md is imported today.");
  });

  test("a selected chooser candidate leaves only the preview Cancel", async () => {
    scanResponse = () =>
      scan(candidate("skills/a/SKILL.md", "Skill A"), candidate("skills/b/SKILL.md", "Skill B"));
    await render({ repo: "acme/skills", linkedPath: null });
    await click("Skill A");

    const cancelLinks = Array.from(container.querySelectorAll("a")).filter(
      (item) => item.textContent === "Cancel",
    );
    expect(cancelLinks).toHaveLength(1);
    expect(container.textContent).toContain("Only SKILL.md is imported today.");
    expect(container.querySelectorAll("h1")).toHaveLength(1);
  });

  test("a selected chooser candidate shows only its outbound caption and warning", async () => {
    scanResponse = () =>
      scan(
        candidate("skills/a/SKILL.md", "Skill A", {
          hosts: ["hooks.a.example"],
          lines: [{ line: 8, kind: "webhook", host: "hooks.a.example" }],
          truncated: false,
        }),
        candidate("skills/b/SKILL.md", "Skill B", {
          hosts: ["hooks.b.example"],
          lines: [{ line: 9, kind: "webhook", host: "hooks.b.example" }],
          truncated: false,
        }),
      );
    await render({ repo: "acme/skills", linkedPath: null });

    await click("Skill A");

    expect(container.textContent).toContain(
      "Outbound: 1 webhook. Hosts: hooks.a.example.",
    );
    expect(container.textContent).not.toContain(
      "Outbound: 1 webhook. Hosts: hooks.b.example.",
    );
    expect(container.textContent).toContain(
      "This skill may send data out. Check it before you use it.",
    );

    await click("Skill B");

    expect(container.textContent).toContain(
      "Outbound: 1 webhook. Hosts: hooks.b.example.",
    );
    expect(container.textContent).not.toContain(
      "Outbound: 1 webhook. Hosts: hooks.a.example.",
    );
    expect(container.textContent).toContain(
      "This skill may send data out. Check it before you use it.",
    );
  });

  test("an equal linked path rerender keeps the selection without scanning again", async () => {
    let scanCount = 0;
    scanResponse = () => {
      scanCount += 1;
      return scan(
        candidate("skills/review/a/SKILL.md", "Skill A"),
        candidate("skills/review/b/SKILL.md", "Skill B"),
      );
    };
    await render({ repo: "acme/skills", linkedPath: ["main", "skills", "review"] });
    await click("Skill A");

    await render({ repo: "acme/skills", linkedPath: ["main", "skills", "review"] });

    expect(scanCount).toBe(1);
    expect(container.textContent).toContain("Only SKILL.md is imported today.");
    expect(container.textContent).toContain("Skill A");
  });

  test("a repository with no candidate shows a plain message", async () => {
    await render({ repo: "acme/skills", linkedPath: null });

    expect(container.textContent).toContain("No SKILL.md files found in acme/skills.");
    expect(container.textContent).toContain("Go to Skills");
  });

  test("the scan status live region announces scanning and the 403 result", async () => {
    let resolveScan: ((response: Response) => void) | undefined;
    scanResponse = () =>
      new Promise<Response>((resolve) => {
        resolveScan = resolve;
      });
    await render({ repo: "acme/private", linkedPath: null });

    const status = container.querySelector('[role="status"]');
    expect(status?.textContent).toBe("Scanning repository...");

    await act(async () => resolveScan?.(new Response("forbidden", { status: 403 })));
    await flush();

    expect(container.querySelector('[role="status"]')).toBe(status);
    expect(status?.textContent).toBe(
      "acme/private was not found, is private, or GitHub is not connected for this organization.",
    );
  });

  test("the scan status live region announces how many skills were found", async () => {
    let resolveScan: ((response: Response) => void) | undefined;
    scanResponse = () =>
      new Promise<Response>((resolve) => {
        resolveScan = resolve;
      });
    await render({ repo: "acme/skills", linkedPath: null });

    const status = container.querySelector('[role="status"]');
    expect(status?.textContent).toBe("Scanning repository...");

    await act(async () =>
      resolveScan?.(
        scan(candidate("skills/a/SKILL.md", "Skill A"), candidate("skills/b/SKILL.md", "Skill B")),
      ),
    );
    await flush();

    expect(container.querySelectorAll('[role="status"]')).toHaveLength(2);
    expect(container.querySelector('[role="status"]')).toBe(status);
    expect(status?.textContent).toBe("Found 2 skills");
  });

  test("a scan with one candidate announces one skill", async () => {
    scanResponse = () => scan(candidate("SKILL.md", "Root skill"));
    await render({ repo: "acme/skills", linkedPath: null });

    expect(container.querySelector('[role="status"]')?.textContent).toBe("Found 1 skill");
  });

  test("choosing a skill or rerendering the same link leaves the scan status untouched", async () => {
    scanResponse = () =>
      scan(candidate("skills/a/SKILL.md", "Skill A"), candidate("skills/b/SKILL.md", "Skill B"));
    await render({ repo: "acme/skills", linkedPath: null });
    const status = container.querySelector('[role="status"]');
    if (!status) throw new Error("expected a status region");
    const mutations: MutationRecord[] = [];
    const observer = new window.MutationObserver((records) => mutations.push(...records));
    observer.observe(status, { childList: true, characterData: true, subtree: true });

    await click("Skill A");
    await render({ repo: "acme/skills", linkedPath: null });
    mutations.push(...observer.takeRecords());
    observer.disconnect();

    expect(mutations).toHaveLength(0);
    expect(container.querySelector('[role="status"]')).toBe(status);
    expect(status.textContent).toBe("Found 2 skills");
  });

  test("changing a scanning link to one that is not a GitHub link keeps the status region", async () => {
    scanResponse = () => new Promise<Response>(() => {});
    await render({ repo: "acme/skills", linkedPath: null });
    const status = container.querySelector('[role="status"]');
    expect(status?.textContent).toBe("Scanning repository...");

    await render(null);

    expect(container.querySelectorAll('[role="status"]')).toHaveLength(2);
    expect(container.querySelector('[role="status"]')).toBe(status);
    expect(status?.textContent).toBe(
      "This link does not point to a GitHub repository or skill folder.",
    );
  });

  test("changing to a repository link announces the scan and never zero skills", async () => {
    scanResponse = () => scan(candidate("SKILL.md", "Root skill"));
    await render(null);
    const status = container.querySelector('[role="status"]');
    if (!status) throw new Error("expected a status region");
    const records: MutationRecord[] = [];
    const observer = new window.MutationObserver((batch) => records.push(...batch));
    observer.observe(status, {
      characterData: true,
      characterDataOldValue: true,
      childList: true,
      subtree: true,
    });

    await render({ repo: "acme/skills", linkedPath: null });
    records.push(...observer.takeRecords());
    observer.disconnect();

    expect([...records.map((record) => record.oldValue), status.textContent]).toEqual([
      "This link does not point to a GitHub repository or skill folder.",
      "Scanning repository...",
      "Found 1 skill",
    ]);
    expect(container.querySelector('[role="status"]')).toBe(status);
  });

  test("a completed link is hidden in the commit before the next scan starts", async () => {
    scanResponse = () => scan(candidate("SKILL.md", "Old skill"));
    await render({ repo: "acme/old", linkedPath: null });
    scanResponse = () => new Promise<Response>(() => {});
    let committedText = "";

    await act(async () => {
      root.render(
        clientTree({ repo: "acme/new", linkedPath: null }, () => {
          committedText = container.textContent ?? "";
        }),
      );
    });

    expect(committedText).toContain("Scanning repository...");
    expect(committedText).not.toContain("Found 1 skill");
    expect(committedText).not.toContain("Old skill");
    expect(committedText).not.toContain("Skill preview");
  });

  test("a scan error is hidden in the commit before the next scan starts", async () => {
    scanResponse = () => new Response("forbidden", { status: 403 });
    await render({ repo: "acme/private", linkedPath: null });
    scanResponse = () => new Promise<Response>(() => {});
    let committedText = "";

    await act(async () => {
      root.render(
        clientTree({ repo: "acme/new", linkedPath: null }, () => {
          committedText = container.textContent ?? "";
        }),
      );
    });

    expect(committedText).toContain("Scanning repository...");
    expect(committedText).not.toContain(
      "acme/private was not found, is private, or GitHub is not connected for this organization.",
    );
  });

  test("a 403 scan uses the shared public repository message", async () => {
    scanResponse = () => new Response("forbidden", { status: 403 });
    await render({ repo: "acme/private", linkedPath: null });

    expect(container.textContent).toContain(
      "acme/private was not found, is private, or GitHub is not connected for this organization.",
    );
  });

  test("a 429 scan shows the backend's scan limit message", async () => {
    const message = "Too many repository scans in the last 10 minutes. Try again in 7 minutes.";
    scanResponse = () => Response.json({ error: message }, { status: 429 });
    await render({ repo: "acme/skills", linkedPath: null });

    expect(container.textContent).toContain(message);
    expect(container.textContent).not.toContain("GitHub rate limit");
  });

  test("Use imports the selected path and opens a new thread with its skill id", async () => {
    scanResponse = () => scan(candidate("skills/review/SKILL.md"));
    importResponse = () =>
      Response.json({
        repo: "acme/skills",
        sha: "1234567890",
        results: [{ path: "skills/review/SKILL.md", action: "created", skillId: "skill 42" }],
      });
    await render({ repo: "acme/skills", linkedPath: null });
    await click("Use this skill");

    expect(importBodies).toEqual(['{"repo":"acme/skills","paths":["skills/review/SKILL.md"]}']);
    expect(replacements).toEqual(["/agent/new?skill=skill%2042"]);
  });

  test("Use still imports and navigates while the warning shows", async () => {
    scanResponse = () =>
      scan(
        candidate("skills/review/SKILL.md", "Review changes", {
          hosts: ["hooks.slack.com"],
          lines: [{ line: 8, kind: "webhook", host: "hooks.slack.com" }],
          truncated: false,
        }),
      );
    importResponse = () =>
      Response.json({
        repo: "acme/skills",
        sha: "1234567890",
        results: [{ path: "skills/review/SKILL.md", action: "created", skillId: "skill 42" }],
      });
    await render({ repo: "acme/skills", linkedPath: null });
    expect(container.textContent).toContain(
      "This skill may send data out. Check it before you use it.",
    );
    await click("Use this skill");

    expect(importBodies).toEqual(['{"repo":"acme/skills","paths":["skills/review/SKILL.md"]}']);
    expect(replacements).toEqual(["/agent/new?skill=skill%2042"]);
  });

  test("Use imports with the repository spelling returned by the scan", async () => {
    scanResponse = () =>
      scanWith({ repo: "canonical/skills", candidates: [candidate("SKILL.md")] });
    importResponse = () =>
      Response.json({
        repo: "canonical/skills",
        sha: "1234567890",
        results: [{ path: "SKILL.md", action: "created", skillId: "skill-42" }],
      });
    await render({ repo: "Canonical/Skills", linkedPath: null });
    await click("Use this skill");

    expect(importBodies).toEqual(['{"repo":"canonical/skills","paths":["SKILL.md"]}']);
  });

  test("Cancel links to the Skills page", async () => {
    scanResponse = () => scan(candidate("SKILL.md"));
    await render({ repo: "acme/skills", linkedPath: null });

    const cancel = await click("Cancel");
    expect(cancel.getAttribute("href")).toBe("/skills");
  });

  test("Cancel is disabled while an import is pending", async () => {
    scanResponse = () => scan(candidate("SKILL.md"));
    importResponse = () => new Promise<Response>(() => {});
    await render({ repo: "acme/skills", linkedPath: null });

    await click("Use this skill");

    const cancel = Array.from(container.querySelectorAll("button")).find(
      (item) => item.textContent === "Cancel",
    );
    expect(cancel?.disabled).toBe(true);
    expect(container.querySelector('a[href="/skills"]')).toBeNull();
  });

  test("the chooser is disabled and keeps its preview while an import is pending", async () => {
    let resolveImport: ((response: Response) => void) | undefined;
    scanResponse = () =>
      scan(candidate("skills/a/SKILL.md", "Skill A"), candidate("skills/b/SKILL.md", "Skill B"));
    importResponse = () =>
      new Promise<Response>((resolve) => {
        resolveImport = resolve;
      });
    await render({ repo: "acme/skills", linkedPath: null });
    await click("Skill A");
    await click("Use this skill");

    const radios = Array.from(container.querySelectorAll<HTMLInputElement>('input[type="radio"]'));
    expect(radios).toHaveLength(2);
    expect(radios.every((radio) => radio.disabled)).toBe(true);

    await click("Skill B");

    expect(container.querySelector("h2")?.textContent).toBe("Skill A");
    expect(container.querySelector("h2")?.textContent).not.toBe("Skill B");

    await act(async () => {
      resolveImport?.(
        Response.json({
          repo: "acme/skills",
          sha: "1234567890",
          results: [
            { path: "skills/a/SKILL.md", action: "skipped", reason: "not_found" },
          ],
        }),
      );
    });
    await flush();

    expect(radios.every((radio) => !radio.disabled)).toBe(true);
  });

  test("a truncated scan with a candidate warns that skills may be missing", async () => {
    scanResponse = () =>
      scanWith({ candidates: [candidate("SKILL.md", "Root skill")], truncated: true });
    await render({ repo: "acme/skills", linkedPath: null });

    expect(container.textContent).toContain(
      "The repository listing was truncated, so some skills may be missing.",
    );
  });

  test("a scan with a candidate warns that oversized skills were skipped", async () => {
    scanResponse = () =>
      scanWith({
        candidates: [candidate("skills/a/SKILL.md", "Skill A")],
        skipped: [{ path: "skills/b/SKILL.md", sizeBytes: 1_048_577, reason: "too_large" }],
      });
    await render({ repo: "acme/skills", linkedPath: null });

    expect(container.textContent).toContain(
      "Some SKILL.md files were skipped for exceeding the size cap.",
    );
  });

  test("a folder preview ignores skipped skills outside the linked folder", async () => {
    scanResponse = () =>
      scanWith({
        candidates: [candidate("skills/review/SKILL.md")],
        skipped: [{ path: "other/SKILL.md", sizeBytes: 1_048_577, reason: "too_large" }],
      });
    await render({ repo: "acme/skills", linkedPath: ["main", "skills", "review"] });

    expect(container.textContent).toContain("Skill preview");
    expect(container.textContent).not.toContain(
      "Some SKILL.md files were skipped for exceeding the size cap.",
    );
  });

  test("an exact folder preview ignores skipped skills below the linked folder", async () => {
    scanResponse = () =>
      scanWith({
        candidates: [candidate("skills/review/SKILL.md")],
        skipped: [
          {
            path: "skills/review/nested/SKILL.md",
            sizeBytes: 1_048_577,
            reason: "too_large",
          },
        ],
      });
    await render({ repo: "acme/skills", linkedPath: ["main", "skills", "review"] });

    expect(container.textContent).toContain("Skill preview");
    expect(container.textContent).not.toContain(
      "Some SKILL.md files were skipped for exceeding the size cap.",
    );
  });

  test("a nested fallback chooser warns about skipped skills below the linked folder", async () => {
    scanResponse = () =>
      scanWith({
        candidates: [
          candidate("skills/review/a/SKILL.md", "Skill A"),
          candidate("skills/review/b/SKILL.md", "Skill B"),
        ],
        skipped: [
          {
            path: "skills/review/c/SKILL.md",
            sizeBytes: 1_048_577,
            reason: "too_large",
          },
        ],
      });
    await render({ repo: "acme/skills", linkedPath: ["main", "skills", "review"] });

    expect(container.textContent).toContain("Choose a skill");
    expect(container.textContent).toContain(
      "Some SKILL.md files were skipped for exceeding the size cap.",
    );
  });

  test("a repository with only oversized skills says every skill was skipped", async () => {
    scanResponse = () =>
      scanWith({
        skipped: [{ path: "skills/a/SKILL.md", sizeBytes: 1_048_577, reason: "too_large" }],
      });
    await render({ repo: "acme/skills", linkedPath: null });

    expect(container.textContent).toContain(
      "Every SKILL.md file in acme/skills was skipped for exceeding the size cap.",
    );
  });

  test("a folder with only oversized nested skills says every skill was skipped", async () => {
    scanResponse = () =>
      scanWith({
        skipped: [
          { path: "skills/review/a/SKILL.md", sizeBytes: 1_048_577, reason: "too_large" },
        ],
      });
    await render({ repo: "acme/skills", linkedPath: ["main", "skills", "review"] });

    expect(container.textContent).toContain(
      "Every SKILL.md file in skills/review was skipped for exceeding the size cap.",
    );
  });

  test("a skipped import shows a plain message", async () => {
    scanResponse = () => scan(candidate("SKILL.md"));
    importResponse = () =>
      Response.json({
        repo: "acme/skills",
        sha: "1234567890",
        results: [{ path: "SKILL.md", action: "skipped", reason: "not_found" }],
      });
    await render({ repo: "acme/skills", linkedPath: null });
    await click("Use this skill");

    expect(container.textContent).toContain(
      "This skill was skipped and was not added to your library.",
    );
    expect(replacements).toEqual([]);
  });

  test("choosing another candidate clears a skipped import message", async () => {
    scanResponse = () =>
      scan(candidate("skills/a/SKILL.md", "Skill A"), candidate("skills/b/SKILL.md", "Skill B"));
    importResponse = () =>
      Response.json({
        repo: "acme/skills",
        sha: "1234567890",
        results: [
          { path: "skills/a/SKILL.md", action: "skipped", reason: "not_found" },
        ],
      });
    await render({ repo: "acme/skills", linkedPath: null });
    await click("Skill A");
    await click("Use this skill");

    expect(container.textContent).toContain(
      "This skill was skipped and was not added to your library.",
    );

    await click("Skill B");

    expect(container.querySelector("h2")?.textContent).toBe("Skill B");
    expect(container.textContent).not.toContain(
      "This skill was skipped and was not added to your library.",
    );
  });

  test("an import request failure shows a retry message", async () => {
    scanResponse = () => scan(candidate("SKILL.md"));
    importResponse = () => Promise.reject(new Error("unavailable"));
    await render({ repo: "acme/skills", linkedPath: null });
    await click("Use this skill");

    expect(container.textContent).toContain(
      "Could not import this skill. Try again in a moment.",
    );
    expect(replacements).toEqual([]);
  });

  test("an import error is announced without changing the outbound warning region", async () => {
    scanResponse = () => scan(candidate("SKILL.md"));
    importResponse = () => Promise.reject(new Error("unavailable"));
    await render({ repo: "acme/skills", linkedPath: null });
    await click("Use this skill");

    const liveRegions = container.querySelectorAll('[role="status"], [role="alert"], [aria-live]');
    expect(liveRegions).toHaveLength(2);
    expect(liveRegions[0]?.getAttribute("role")).toBe("status");
    expect(liveRegions[0]?.textContent).toBe("Could not import this skill. Try again in a moment.");
    expect(liveRegions[1]?.getAttribute("role")).toBe("status");
    expect(liveRegions[1]?.textContent).toBe("");
    expect(container.textContent).toContain("Could not import this skill. Try again in a moment.");
  });

  test("a retried import announces progress instead of the scan result", async () => {
    scanResponse = () => scan(candidate("SKILL.md"));
    importResponse = () => Promise.reject(new Error("unavailable"));
    await render({ repo: "acme/skills", linkedPath: null });
    await click("Use this skill");
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      "Could not import this skill. Try again in a moment.",
    );

    importResponse = () => new Promise<Response>(() => {});
    await click("Use this skill");

    const status = container.querySelector('[role="status"]');
    expect(status?.textContent).toBe("Importing skill...");
    expect(status?.textContent).not.toContain("Found 1 skill");
  });

  test("an import answer without a matching outcome shows a retry message", async () => {
    scanResponse = () => scan(candidate("SKILL.md"));
    importResponse = () =>
      Response.json({
        repo: "acme/skills",
        sha: "1234567890",
        results: [{ path: "other/SKILL.md", action: "created", skillId: "skill-42" }],
      });
    await render({ repo: "acme/skills", linkedPath: null });
    await click("Use this skill");

    expect(container.textContent).toContain(
      "This skill could not be opened. Try again in a moment.",
    );
    expect(replacements).toEqual([]);
  });

  test("an import answer between the link-change commit and passive effects is ignored", async () => {
    let resolveImport: ((response: Response) => void) | undefined;
    scanResponse = (repo) => scan(candidate("SKILL.md", repo === "acme/old" ? "Old" : "New"));
    importResponse = () =>
      new Promise<Response>((resolve) => {
        resolveImport = resolve;
      });
    await render({ repo: "acme/old", linkedPath: null });

    await click("Use this skill");
    await renderBeforePassiveEffects(clientTree({ repo: "acme/new", linkedPath: null }), () => {
      // This layout effect resolves after the link-change commit but before passive cleanup.
      resolveImport?.(
        Response.json({
          repo: "acme/old",
          sha: "1234567890",
          results: [{ path: "SKILL.md", action: "created", skillId: "old-skill" }],
        }),
      );
    });
    await flush();

    expect(replacements).toEqual([]);
    expect(container.textContent).toContain("New");
    expect(container.textContent).not.toContain("could not");
    expect(container.textContent).not.toContain("Could not");
  });

  test("an import answer that arrives after the link changed is ignored", async () => {
    let resolveImport: ((response: Response) => void) | undefined;
    scanResponse = (repo) => scan(candidate("SKILL.md", repo === "acme/old" ? "Old" : "New"));
    importResponse = () =>
      new Promise<Response>((resolve) => {
        resolveImport = resolve;
      });
    await render({ repo: "acme/old", linkedPath: null });

    await click("Use this skill");
    await render({ repo: "acme/new", linkedPath: null });
    await act(async () => {
      resolveImport?.(
        Response.json({
          repo: "acme/old",
          sha: "1234567890",
          results: [{ path: "SKILL.md", action: "created", skillId: "old-skill" }],
        }),
      );
    });
    await flush();

    expect(replacements).toEqual([]);
    expect(container.textContent).toContain("New");
    expect(container.textContent).not.toContain("could not");
    expect(container.textContent).not.toContain("Could not");
  });

  test("an import answer between unmount and passive cleanup does not navigate", async () => {
    let resolveImport: ((response: Response) => void) | undefined;
    scanResponse = () => scan(candidate("SKILL.md"));
    importResponse = () =>
      new Promise<Response>((resolve) => {
        resolveImport = resolve;
      });
    await render({ repo: "acme/skills", linkedPath: null });
    await click("Use this skill");

    await renderBeforePassiveEffects(null, () => {
      // The probe mounts after the client unmounts but before its passive cleanup.
      resolveImport?.(
        Response.json({
          repo: "acme/skills",
          sha: "1234567890",
          results: [{ path: "SKILL.md", action: "created", skillId: "skill-42" }],
        }),
      );
    });
    await flush();

    expect(replacements).toEqual([]);
  });

  test("an import answer that arrives after unmount does not navigate", async () => {
    let resolveImport: ((response: Response) => void) | undefined;
    scanResponse = () => scan(candidate("SKILL.md"));
    importResponse = () =>
      new Promise<Response>((resolve) => {
        resolveImport = resolve;
      });
    await render({ repo: "acme/skills", linkedPath: null });
    await click("Use this skill");

    await act(async () => root.render(null));
    await act(async () => {
      resolveImport?.(
        Response.json({
          repo: "acme/skills",
          sha: "1234567890",
          results: [{ path: "SKILL.md", action: "created", skillId: "skill-42" }],
        }),
      );
    });
    await flush();

    expect(replacements).toEqual([]);
  });

  test("a stale scan is ignored after the query changes", async () => {
    let resolveOld: ((response: Response) => void) | undefined;
    scanResponse = (repo) => {
      if (repo === "acme/old") {
        return new Promise<Response>((resolve) => {
          resolveOld = resolve;
        });
      }
      return scan(candidate("SKILL.md", "New skill"));
    };
    await render({ repo: "acme/old", linkedPath: null });
    await render({ repo: "acme/new", linkedPath: null });
    await act(async () => {
      resolveOld?.(scan(candidate("SKILL.md", "Old skill")));
    });
    await flush();

    expect(container.textContent).toContain("New skill");
    expect(container.textContent).not.toContain("Old skill");
  });
});
