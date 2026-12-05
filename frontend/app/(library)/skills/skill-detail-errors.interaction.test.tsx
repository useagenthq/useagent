// Skill detail failures are asserted at the rendered dialog boundary. The
// real skills API uses a stubbed fetch for the full-record load and resync.
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

if (typeof window === "undefined") GlobalRegistrator.register({ url: "http://localhost:3000/" });

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const React = await import("react");
const { act } = React;
mock.module("@radix-ui/react-use-layout-effect", () => ({ useLayoutEffect: React.useLayoutEffect }));
const { createRoot } = await import("react-dom/client");
const { SkillDetailDialog } = await import("./skill-detail-dialog");
type Skill = import("./skills-data").Skill;

const skill: Skill = {
  id: "skill-1",
  name: "Review changes",
  kind: "skill",
  description: "Review a change carefully.",
  tags: [],
  sections: { overview: [], procedure: [], verify: [] },
  version: 1,
  sourceRepo: "acme/skills",
  sourcePath: ".claude/skills/review/SKILL.md",
  sourceSha: "1234567890",
  usageCount: 0,
};

const fullRecord = {
  id: skill.id,
  name: skill.name,
  kind: skill.kind,
  description: skill.description,
  tags: skill.tags,
  sections: { overview: ["Read the change"], procedure: [], verify: [] },
  current_version: skill.version,
  source_repo: skill.sourceRepo,
  source_path: skill.sourcePath,
  source_sha: skill.sourceSha,
  usage_count: skill.usageCount,
};

const originalFetch = globalThis.fetch;
let detailResponse: () => Response;
let resyncResponse: () => Response;
let root: ReturnType<typeof createRoot> | null = null;
let container: HTMLElement | null = null;

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function dialog(): HTMLElement {
  const match = Array.from(document.body.querySelectorAll<HTMLElement>('[role="dialog"]')).find(
    (element) => element.querySelector("h2")?.textContent === skill.name,
  );
  if (!match) throw new Error("skill detail dialog did not open");
  return match;
}

function button(label: string): HTMLButtonElement {
  const match = Array.from(dialog().querySelectorAll("button")).find((element) =>
    (element.textContent ?? "").includes(label),
  );
  if (!match) throw new Error(`no button labelled ${label}`);
  return match;
}

async function click(element: HTMLButtonElement) {
  await act(async () => {
    element.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  });
  await flush();
}

beforeEach(async () => {
  detailResponse = () => Response.json(fullRecord);
  resyncResponse = () => Response.json({ error: "unavailable" }, { status: 500 });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (path === `/api/skills/${skill.id}` && !init?.method) return detailResponse();
    if (path === "/api/skills/import" && init?.method === "POST") return resyncResponse();
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

async function mount() {
  await act(async () => {
    root?.render(
      <SkillDetailDialog
        group={{ key: skill.name.toLowerCase(), name: skill.name, variants: [skill] }}
        onOpenChange={() => {}}
        onRun={() => {}}
        onChanged={() => {}}
      />,
    );
  });
  await flush();
}

describe("SkillDetailDialog failures", () => {
  test("shows the full-instructions load failure in the open dialog", async () => {
    detailResponse = () => new Response("unavailable", { status: 500 });
    await mount();

    expect(dialog().textContent).toContain(
      "Could not load the full instructions. Try again in a moment.",
    );
  });

  test("shows a connection message when resync fails", async () => {
    await mount();
    await click(button("Resync from source"));

    expect(dialog().textContent).toContain(
      "Could not resync this skill. Check your connection and try again.",
    );
  });

  test("explains that the existing source is unavailable when resync returns 403", async () => {
    resyncResponse = () => Response.json({ error: "forbidden" }, { status: 403 });
    await mount();
    await click(button("Resync from source"));

    expect(dialog().textContent).toContain(
      "Could not resync this skill. Restore access to its source repository, then try again.",
    );
  });

  test("uses the connection message when a 502 error text ends in HTTP 403", async () => {
    resyncResponse = () =>
      Response.json(
        { error: "GitHub repository visibility read failed: HTTP 403" },
        { status: 502 },
      );
    await mount();
    await click(button("Resync from source"));

    expect(dialog().textContent).toContain(
      "Could not resync this skill. Check your connection and try again.",
    );
    expect(dialog().textContent).not.toContain(
      "Restore access to its source repository",
    );
  });
});
