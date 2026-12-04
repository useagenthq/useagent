import { afterEach, beforeEach, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { ReactNode } from "react";
import { PathnameContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";

if (typeof window === "undefined") GlobalRegistrator.register({ url: "http://localhost:3000/" });

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { act, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { SidebarProjects } = await import("./sidebar-projects");
const { SidebarThreadsProvider } = await import("./sidebar-threads-provider");
const { invalidateSession } = await import("@/lib/auth");

function sidebarSkeleton(): Element | null {
  for (const el of container?.querySelectorAll('[role="status"]') ?? []) {
    if (el.textContent === "Loading sidebar threads") return el;
  }
  return null;
}

const originalFetch = globalThis.fetch;
const originalEventSource = globalThis.EventSource;
let root: ReturnType<typeof createRoot> | null = null;
let container: HTMLElement | null = null;
let runsGate: Promise<void> | null = null;
let openRunsGate: () => void = () => {};
let runsList: unknown[] = [];

const run = {
  id: "thread-1",
  prompt: "Loaded thread",
  model: "openai/gpt-5.6-luna",
  engine: "opencode",
  status: "completed",
  summary: null,
  duration_ms: null,
  project_id: null,
  repo: null,
  repos: [],
  repo_specs: [],
  connector: null,
  created_at: "2026-12-03T20:00:00.000Z",
  updated_at: "2026-12-03T20:00:00.000Z",
  latest_run_id: "thread-1",
  latest_status: "completed",
  latest_created_at: "2026-12-03T20:00:00.000Z",
  latest_updated_at: "2026-12-03T20:00:00.000Z",
};

class OpenEventSource {
  addEventListener(type: string, listener: EventListener) {
    if (type === "open") queueMicrotask(() => listener(new Event("open")));
  }
  close() {}
}

function Harness() {
  const [shown, setShown] = useState(true);
  return (
    <>
      <button type="button" onClick={() => setShown((value) => !value)}>
        Toggle
      </button>
      {shown ? <SidebarProjects /> : null}
    </>
  );
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  runsGate = null;
  runsList = [run];
  globalThis.EventSource = OpenEventSource as unknown as typeof EventSource;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const path = String(input);
    if (path === "/api/auth/get-session") {
      return Response.json({
        user: { id: "user-1", name: "User", email: "user@example.com", image: null },
        session: { activeOrganizationId: "org-1" },
      });
    }
    if (path.startsWith("/api/runs?")) {
      if (runsGate) await runsGate;
      return Response.json({ runs: runsList });
    }
    if (path.startsWith("/api/threads/relationships?")) {
      return Response.json({ relationships: [], has_more: false, next_cursor: null });
    }
    if (path === "/api/repos") return Response.json({ configured: false, repos: [] });
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
});

afterEach(async () => {
  // Never leave the shared sidebar request waiting on a gate a failed test did not open.
  openRunsGate();
  await act(async () => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  globalThis.fetch = originalFetch;
  invalidateSession();
  if (originalEventSource) globalThis.EventSource = originalEventSource;
  else delete (globalThis as { EventSource?: typeof EventSource }).EventSource;
  window.localStorage.clear();
});

async function mount(node: ReactNode) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <PathnameContext.Provider value="/agent/new">
        <SidebarThreadsProvider>{node}</SidebarThreadsProvider>
      </PathnameContext.Provider>,
    );
  });
}

for (const [name, runs, after] of [
  ["a loaded thread", [run], "Loaded thread"],
  ["no threads", [], null],
] as const) {
  test(`the first thread snapshot shows the skeleton, then ${name}`, async () => {
    runsGate = new Promise((resolve) => {
      openRunsGate = resolve;
    });
    runsList = [...runs];
    await mount(<SidebarProjects />);
    await flush();

    expect(sidebarSkeleton()).not.toBeNull();
    expect(container?.textContent).not.toContain("Loaded thread");

    openRunsGate();
    await flush();
    await flush();

    expect(sidebarSkeleton()).toBeNull();
    if (after) expect(container?.textContent).toContain(after);
    else expect(container?.textContent).toBe("");
  });
}

test("remounting with a loaded thread snapshot never flashes the sidebar skeleton", async () => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <PathnameContext.Provider value="/agent/new">
        <SidebarThreadsProvider>
          <Harness />
        </SidebarThreadsProvider>
      </PathnameContext.Provider>,
    );
  });
  await flush();

  expect(container.textContent).toContain("Loaded thread");
  expect(sidebarSkeleton()).toBeNull();

  const toggle = container.querySelector("button");
  if (!toggle) throw new Error("missing toggle");
  await act(async () => toggle.click());

  const flashed: string[] = [];
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (!(node instanceof Element)) continue;
        if (node.textContent?.includes("Loading sidebar threads")) flashed.push("status");
      }
    }
  });
  observer.observe(container, { childList: true, subtree: true });
  await act(async () => toggle.click());
  await flush();
  observer.disconnect();

  expect(container.textContent).toContain("Loaded thread");
  expect(flashed).toEqual([]);
  expect(sidebarSkeleton()).toBeNull();
});
