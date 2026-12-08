import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { renderToStaticMarkup } from "react-dom/server";

if (typeof window === "undefined") {
  GlobalRegistrator.register({ url: "http://localhost:3000/agent/new" });
}

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

mock.module("next/navigation", () => ({
  useRouter: () => ({ replace: () => {}, push: () => {}, refresh: () => {} }),
  usePathname: () => "/agent/new",
  useSearchParams: () => new URLSearchParams(),
}));

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { RunnerSettingsProvider } = await import("@/components/runners/runner-settings-context");
const { NewTaskComposer } = await import("./new-task-composer");
const { shouldShowStarterTasks, STARTER_TASKS, StarterTasks } = await import("./starter-tasks");

const EM_DASH = String.fromCharCode(0x2014);
const originalFetch = globalThis.fetch;
const originalEventSource = globalThis.EventSource;

class StubEventSource {
  addEventListener() {}
  removeEventListener() {}
  close() {}
}

let root: ReturnType<typeof createRoot> | null = null;
let container: HTMLDivElement | null = null;
let fetchCalls: { url: string; method: string }[] = [];

function stubFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = String(input);
  const method = (init?.method ?? "GET").toUpperCase();
  fetchCalls.push({ url, method });

  if (url.includes("/api/capabilities")) {
    return Promise.resolve(
      Response.json({
        engines: ["opencode"],
        models: { opencode: ["openrouter/glm-5.3:free"] },
        model_details: {
          opencode: [{ id: "openrouter/glm-5.3:free", provider: "openrouter", dispatchable: true }],
        },
        readiness: { opencode: { ready: true } },
      }),
    );
  }
  if (url.includes("/api/repos")) {
    return Promise.resolve(Response.json({ configured: false, repos: [] }));
  }
  if (url.includes("/api/commands")) {
    return Promise.resolve(Response.json({ commands: [] }));
  }
  if (url.includes("/api/provider-connections") || url.includes("/api/secrets")) {
    return Promise.resolve(Response.json({ connections: [], secrets: [] }));
  }
  if (url.includes("/api/config")) {
    return Promise.resolve(Response.json({ offeredProviders: [], servedProviders: ["opencode"] }));
  }
  return Promise.resolve(Response.json({}));
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("shouldShowStarterTasks visibility rules", () => {
  test("shows starters only when recent runs loaded cleanly with zero runs", () => {
    expect(shouldShowStarterTasks([])).toBe(true);
  });

  test("hides starters when the account already has at least one run", () => {
    expect(shouldShowStarterTasks([{ id: "run-1" }])).toBe(false);
    expect(shouldShowStarterTasks([{ id: "run-1" }, { id: "run-2" }])).toBe(false);
  });

  test("hides starters during loading (undefined) and on fetch error (null)", () => {
    expect(shouldShowStarterTasks(undefined)).toBe(false);
    expect(shouldShowStarterTasks(null)).toBe(false);
  });
});

describe("StarterTasks markup and copy", () => {
  test("renders 4 accessible starter buttons with plain copy and no em dashes", () => {
    expect(STARTER_TASKS).toHaveLength(4);
    for (const task of STARTER_TASKS) {
      expect(task.prompt.trim().length).toBeGreaterThan(10);
      expect(task.prompt).not.toContain(EM_DASH);
    }

    const html = renderToStaticMarkup(<StarterTasks onSelect={() => {}} />);
    expect(html).toContain('aria-labelledby="starter-tasks-heading"');
    expect(html).toContain('id="starter-tasks-heading"');
    expect(html).toContain("Try a starter task");
    expect(html).not.toContain(EM_DASH);

    const buttonMatches = html.match(/<button[^>]*type="button"/g) ?? [];
    expect(buttonMatches).toHaveLength(4);
    for (const task of STARTER_TASKS) {
      expect(html).toContain(task.prompt);
    }
  });
});

describe("NewTaskComposer starter task interactions", () => {
  beforeEach(() => {
    fetchCalls = [];
    globalThis.fetch = stubFetch as typeof fetch;
    globalThis.EventSource = StubEventSource as unknown as typeof EventSource;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root?.unmount());
    root = null;
    container?.remove();
    container = null;
    globalThis.fetch = originalFetch;
    globalThis.EventSource = originalEventSource;
  });

  async function mountComposer(showStarters: boolean) {
    await act(async () => {
      root?.render(
        <RunnerSettingsProvider>
          <NewTaskComposer skills={[]} showStarters={showStarters} />
        </RunnerSettingsProvider>,
      );
    });
    await flush();
  }

  function starterButtons(): HTMLButtonElement[] {
    const section = container?.querySelector('section[aria-labelledby="starter-tasks-heading"]');
    if (!section) return [];
    return Array.from(section.querySelectorAll<HTMLButtonElement>("button[type='button']"));
  }

  function composerTextarea(): HTMLTextAreaElement {
    const el = container?.querySelector<HTMLTextAreaElement>("textarea");
    if (!el) throw new Error("Expected composer textarea to render");
    return el;
  }

  test("renders all 4 starters when showStarters is true and hides them when false", async () => {
    await mountComposer(true);
    const buttons = starterButtons();
    expect(buttons).toHaveLength(4);
    expect(buttons.map((b) => b.textContent)).toEqual(STARTER_TASKS.map((t) => t.prompt));

    await mountComposer(false);
    expect(starterButtons()).toHaveLength(0);
  });

  test("clicking a starter populates and focuses the composer without submitting", async () => {
    await mountComposer(true);
    const buttons = starterButtons();
    const first = buttons[0];
    if (!first) throw new Error("Expected first starter button");

    await act(async () => {
      first.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    });
    await flush();

    const textarea = composerTextarea();
    expect(textarea.value).toBe(STARTER_TASKS[0]?.prompt);
    expect(document.activeElement).toBe(textarea);

    const postRunCalls = fetchCalls.filter(
      (call) => call.method === "POST" && call.url.includes("/api/runs"),
    );
    expect(postRunCalls).toHaveLength(0);
  });

  test("clicking a second starter updates the composer text cleanly without submitting", async () => {
    await mountComposer(true);
    const buttons = starterButtons();
    const first = buttons[0];
    const third = buttons[2];
    if (!first || !third) throw new Error("Expected starter buttons");

    await act(async () => {
      first.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    });
    await flush();
    expect(composerTextarea().value).toBe(STARTER_TASKS[0]?.prompt);

    await act(async () => {
      third.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    });
    await flush();
    expect(composerTextarea().value).toBe(STARTER_TASKS[2]?.prompt);
    expect(document.activeElement).toBe(composerTextarea());

    const postRunCalls = fetchCalls.filter(
      (call) => call.method === "POST" && call.url.includes("/api/runs"),
    );
    expect(postRunCalls).toHaveLength(0);
  });

  test("clicking a starter again after editing restores the starter prompt cleanly", async () => {
    await mountComposer(true);
    const second = starterButtons()[1];
    if (!second) throw new Error("Expected second starter button");

    await act(async () => {
      second.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    });
    await flush();
    expect(composerTextarea().value).toBe(STARTER_TASKS[1]?.prompt);

    // Simulate the user editing the textarea, then clicking the same starter again.
    await act(async () => {
      const textarea = composerTextarea();
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype,
        "value",
      )?.set;
      setter?.call(textarea, "Custom edited draft");
      textarea.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    await flush();
    expect(composerTextarea().value).toBe("Custom edited draft");

    await act(async () => {
      second.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    });
    await flush();
    expect(composerTextarea().value).toBe(STARTER_TASKS[1]?.prompt);
    expect(document.activeElement).toBe(composerTextarea());
  });
});
