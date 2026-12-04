import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

if (typeof window === "undefined") GlobalRegistrator.register({ url: "http://localhost:3000/" });

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const originalMatchMedia = window.matchMedia;
window.matchMedia = ((query: string) => ({
  matches: query.includes("prefers-reduced-motion"),
  media: query,
  onchange: null,
  addListener() {},
  removeListener() {},
  addEventListener() {},
  removeEventListener() {},
  dispatchEvent: () => false,
})) as typeof window.matchMedia;

const originalAnimate = Element.prototype.animate;
Element.prototype.animate = (() => {
  const animation = {
    currentTime: 0,
    startTime: 0,
    playbackRate: 1,
    playState: "running",
    effect: { getComputedTiming: () => ({ duration: 0 }) },
    onfinish: null as (() => void) | null,
    play() {
      animation.playState = "running";
    },
    pause() {
      animation.playState = "paused";
    },
    finish() {
      animation.playState = "finished";
      animation.onfinish?.();
    },
    cancel() {
      animation.playState = "idle";
    },
    commitStyles() {},
  };
  return animation as unknown as Animation;
}) as typeof Element.prototype.animate;

class FakeEventSource extends EventTarget {
  close() {}
}

const originalEventSource = globalThis.EventSource;
globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { FleetLimits } = await import("./fleet-limits");

const originalFetch = globalThis.fetch;
const originalSetInterval = globalThis.setInterval;
const originalClearInterval = globalThis.clearInterval;
let fleetReply: () => Response | Promise<Response>;
let capacityReply: () => Response | Promise<Response>;
let poll: (() => void) | null = null;
let root: ReturnType<typeof createRoot> | null = null;
let container: HTMLElement | null = null;

const fleet = (model: string, tokens: number) => ({
  models: [
    {
      model,
      runs: 1,
      completed: 1,
      avgMs: 1000,
      tokens,
      cost: 1,
    },
  ],
  totalTokens: tokens,
  totalCost: 1,
  totalRuns: 1,
  machine: {
    snapshot: "snapshot-1",
    sandboxes: { active: 1, idle: 0, liveThreads: 1 },
  },
});

const capacity = {
  org: { activeSandboxes: 1, maxActiveSandboxes: 4, queued: 0, queueDepthLimit: 8 },
  global: { activeSandboxes: 2, maxActiveSandboxes: 10, saturated: false },
};

async function withDeadline<T>(work: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out`)), 1000);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function settle(label: string) {
  await withDeadline(
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }),
    label,
  );
}

async function mount() {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await withDeadline(
    act(async () => root?.render(<FleetLimits />)),
    "fleet mount",
  );
  await settle("first fleet load");
}

async function clickTryAgain() {
  const button = Array.from(container?.querySelectorAll("button") ?? []).find(
    (candidate) => candidate.textContent?.trim() === "Try again",
  );
  if (!button) throw new Error("no Try again button");
  await withDeadline(
    act(async () => {
      button.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    }),
    "fleet retry click",
  );
  await settle("fleet retry result");
}

async function runPoll() {
  if (!poll) throw new Error("no fleet poll registered");
  await withDeadline(
    act(async () => poll?.()),
    "fleet poll",
  );
  await settle("fleet poll result");
}

function usageTotal(): string | null | undefined {
  return container?.querySelector(".sr-only")?.textContent;
}

beforeEach(() => {
  poll = null;
  fleetReply = () => Response.json(fleet("first/model", 1000));
  capacityReply = () => Response.json(capacity);
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const path = String(input);
    if (path === "/api/fleet") return fleetReply();
    if (path === "/api/fleet/capacity") return capacityReply();
    throw new Error(`unexpected request: ${path}`);
  }) as typeof fetch;
  globalThis.setInterval = ((handler: TimerHandler) => {
    if (typeof handler !== "function") throw new Error("expected a poll function");
    poll = () => handler();
    return 1 as unknown as ReturnType<typeof setInterval>;
  }) as unknown as typeof setInterval;
  globalThis.clearInterval = (() => {}) as typeof clearInterval;
});

afterEach(async () => {
  if (root)
    await withDeadline(
      act(async () => root?.unmount()),
      "fleet unmount",
    );
  container?.remove();
  root = null;
  container = null;
  globalThis.fetch = originalFetch;
  globalThis.setInterval = originalSetInterval;
  globalThis.clearInterval = originalClearInterval;
});

afterAll(() => {
  globalThis.EventSource = originalEventSource;
  window.matchMedia = originalMatchMedia;
  Element.prototype.animate = originalAnimate;
});

describe("fleet limits load state", () => {
  test("a failed first load shows an error line instead of loading, and Try again recovers", async () => {
    fleetReply = () => new Response("", { status: 503 });
    await mount();

    expect(container?.querySelector('[role="alert"]')?.textContent).toBe(
      "Couldn’t load thisCheck your connection and try again.",
    );
    expect(container?.textContent).toContain("Try again");
    expect(container?.textContent).not.toContain("Loading usage");

    fleetReply = () => Response.json(fleet("recovered/model", 2000));
    await clickTryAgain();

    expect(container?.querySelector('[role="alert"]')).toBeNull();
    expect(usageTotal()).toBe("2K");
  });

  test("a good capacity snapshot remains visible when the first fleet load fails", async () => {
    fleetReply = () => new Response("", { status: 503 });
    await mount();

    expect(container?.querySelector('[role="alert"]')).not.toBeNull();
    expect(container?.textContent).toContain("Capacity · fleet");
    expect(container?.textContent).toContain("Org sandboxes · in use1 / 4");
    expect(container?.textContent).not.toContain("Loading usage");
  });

  test("a failed later poll keeps good numbers and a good poll clears the error", async () => {
    await mount();
    expect(usageTotal()).toBe("1K");

    fleetReply = () => new Response("", { status: 503 });
    await runPoll();

    expect(container?.querySelector('[role="alert"]')?.textContent).toBe(
      "Couldn’t load thisCheck your connection and try again.",
    );
    expect(usageTotal()).toBe("1K");
    expect(container?.querySelector(".mb-3")).toBeNull();
    expect(container?.querySelectorAll(".bg-separator-border-strong")).toHaveLength(3);

    fleetReply = () => Response.json(fleet("second/model", 3000));
    await runPoll();

    expect(container?.querySelector('[role="alert"]')).toBeNull();
    expect(usageTotal()).toBe("3K");
  });

  test("an invalid fleet shape is a load failure", async () => {
    fleetReply = () => Response.json({ models: "not a list" });
    await mount();

    expect(container?.querySelector('[role="alert"]')?.textContent).toBe(
      "Couldn’t load thisCheck your connection and try again.",
    );
    expect(container?.textContent).not.toContain("Loading usage");
  });

  test("an unreadable fleet response is a load failure", async () => {
    fleetReply = () => new Response("not json", { status: 200 });
    await mount();

    expect(container?.querySelector('[role="alert"]')?.textContent).toBe(
      "Couldn’t load thisCheck your connection and try again.",
    );
  });

  test("a capacity failure does not hide a good fleet snapshot", async () => {
    capacityReply = () => Promise.reject(new Error("capacity offline"));
    await mount();

    expect(container?.querySelector('[role="alert"]')).toBeNull();
    expect(usageTotal()).toBe("1K");
  });

  test("a slow failed poll cannot replace a newer good poll", async () => {
    await mount();

    let finishSlowPoll: ((response: Response) => void) | undefined;
    fleetReply = () =>
      new Promise<Response>((resolve) => {
        finishSlowPoll = resolve;
      });
    await runPoll();

    fleetReply = () => Response.json(fleet("newer/model", 4000));
    await runPoll();
    expect(usageTotal()).toBe("4K");

    if (!finishSlowPoll) throw new Error("slow poll did not start");
    finishSlowPoll(new Response("", { status: 503 }));
    await settle("slow fleet poll result");

    expect(container?.querySelector('[role="alert"]')).toBeNull();
    expect(usageTotal()).toBe("4K");
  });

  test("overlapping loads that resolve in request order each apply", async () => {
    await mount();

    const pending: Array<(response: Response) => void> = [];
    fleetReply = () =>
      new Promise<Response>((resolve) => {
        pending.push(resolve);
      });

    await runPoll();
    await runPoll();
    await runPoll();
    expect(pending).toHaveLength(3);

    pending[0]?.(Response.json(fleet("first-overlap/model", 2000)));
    await settle("first overlapping fleet result");
    expect(usageTotal()).toBe("2K");

    pending[1]?.(Response.json(fleet("second-overlap/model", 3000)));
    await settle("second overlapping fleet result");
    expect(usageTotal()).toBe("3K");

    pending[2]?.(Response.json(fleet("third-overlap/model", 4000)));
    await settle("third overlapping fleet result");
    expect(usageTotal()).toBe("4K");
  });

  test("a response older than the last applied response is dropped", async () => {
    await mount();

    let finishOlderPoll: ((response: Response) => void) | undefined;
    fleetReply = () =>
      new Promise<Response>((resolve) => {
        finishOlderPoll = resolve;
      });
    await runPoll();

    fleetReply = () => Response.json(fleet("newer/model", 5000));
    await runPoll();
    expect(usageTotal()).toBe("5K");

    if (!finishOlderPoll) throw new Error("older poll did not start");
    finishOlderPoll(Response.json(fleet("older/model", 2000)));
    await settle("older fleet poll result");

    expect(usageTotal()).toBe("5K");
  });
});
