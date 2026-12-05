import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { StrictMode, useState } from "react";
import type { UseAgentDesktopBridge } from "@/components/runners/desktop-bridge";
import { useQuickAskPrompt, useSubmitQuickAsk } from "./use-quick-ask";

if (typeof window === "undefined") GlobalRegistrator.register({ url: "http://localhost:3000/agent/new" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { act } = await import("react");
const { createRoot, hydrateRoot } = await import("react-dom/client");
const { renderToString } = await import("react-dom/server");

async function beforeDeadline<T>(promise: Promise<T>): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_resolve, reject) => setTimeout(() => reject(new Error("test deadline exceeded")), 1_000)),
  ]);
}

let root: ReturnType<typeof createRoot>;
let container: HTMLDivElement;
let submissions: string[];
let editPrompt: (value: string) => void;
let setManualSubmitting: (value: boolean) => void;

function Harness({ bridge, ready }: { bridge: UseAgentDesktopBridge | null; ready: boolean }) {
  const [prompt, setPrompt] = useState("");
  const [submitting, setSubmitting] = useState(false);
  editPrompt = setPrompt;
  setManualSubmitting = setSubmitting;
  const pending = useQuickAskPrompt(bridge, true, prompt, setPrompt);
  useSubmitQuickAsk(pending, ready, prompt, submitting, async () => { submissions.push(prompt); });
  return <output>{prompt}</output>;
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  submissions = [];
  editPrompt = () => undefined;
  setManualSubmitting = () => undefined;
});

afterEach(async () => {
  await beforeDeadline(act(async () => root.unmount()));
  container.remove();
});

async function render(bridge: UseAgentDesktopBridge | null, ready: boolean) {
  await beforeDeadline(act(async () => {
    root.render(<StrictMode><Harness bridge={bridge} ready={ready} /></StrictMode>);
    await new Promise((resolve) => setTimeout(resolve, 0));
  }));
}

async function settle(work: () => void = () => undefined) {
  await beforeDeadline(act(async () => {
    work();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }));
}

/** Like the desktop app: it keeps the quick ask until the page confirms it holds it, and says when one waits. */
function desktopApp(waiting: string | null = null) {
  let delayed: Promise<string | null> | null = null;
  const listeners = new Set<() => void>();
  const confirmed: string[] = [];
  let takes = 0;
  const bridge = {
    version: "0.0.5",
    platform: "darwin" as const,
    connectRunner: async () => {},
    runnerStatus: async () => ({ state: "online" as const }),
    openExternal: () => {},
    takeQuickAsk: async () => {
      takes += 1;
      return delayed ?? waiting;
    },
    confirmQuickAsk: (text: string) => {
      confirmed.push(text);
      if (text === waiting) waiting = null;
    },
    onQuickAsk: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  } satisfies UseAgentDesktopBridge;
  return {
    bridge,
    listeners,
    confirmed,
    takes: () => takes,
    waiting: () => waiting,
    /** A new quick ask arrives while the page is open. */
    send: (text: string) => settle(() => {
      waiting = text;
      for (const listener of listeners) listener();
    }),
    /** The next take answers only when the returned function runs, as a slow reply would. */
    delayTake: () => {
      const reply = Promise.withResolvers<string | null>();
      delayed = reply.promise;
      return (text: string) => settle(() => {
        waiting = text;
        reply.resolve(text);
      });
    },
  };
}

describe("quick ask composer lifecycle", () => {
  test("takes once, keeps the prompt while not ready, then submits once", async () => {
    let takes = 0;
    const bridge = {
      version: "0.0.5",
      platform: "darwin" as const,
      connectRunner: async () => {},
      runnerStatus: async () => ({ state: "online" as const }),
      openExternal: () => {},
      takeQuickAsk: async () => { takes += 1; return "Start from the shortcut"; },
    };
    await render(bridge, false);
    expect(container.textContent).toBe("Start from the shortcut");
    expect(takes).toBe(1);
    expect(submissions).toEqual([]);

    await render(bridge, true);
    expect(submissions).toEqual(["Start from the shortcut"]);
    await render(bridge, true);
    expect(submissions).toEqual(["Start from the shortcut"]);
    expect(takes).toBe(1);
  });

  test("keeps a person's edit and cancels automatic submission", async () => {
    const bridge = {
      version: "0.0.5",
      platform: "darwin" as const,
      connectRunner: async () => {},
      runnerStatus: async () => ({ state: "online" as const }),
      openExternal: () => {},
      takeQuickAsk: async () => "Shortcut text",
    };
    await render(bridge, false);
    await beforeDeadline(act(async () => editPrompt("Person's edit")));
    await render(bridge, true);
    expect(container.textContent).toBe("Person's edit");
    expect(submissions).toEqual([]);
  });

  test("a touched New thread keeps its draft as it is, nothing sends, and the quick ask stays with the app", async () => {
    const app = desktopApp();
    const reply = app.delayTake();
    await render(app.bridge, false);
    await settle(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "W" })));
    await beforeDeadline(act(async () => editPrompt("What I started typing")));
    await reply("Shortcut text");
    await render(app.bridge, true);
    expect(container.textContent).toBe("What I started typing");
    expect(app.confirmed).toEqual([]);
    expect(app.waiting()).toBe("Shortcut text");

    // A later quick ask while the draft is there: no reload, nothing taken, nothing sent.
    const assign = spyOn(window.location, "assign").mockImplementation(() => {});
    try {
      await app.send("Another quick ask");
      expect(assign).not.toHaveBeenCalled();
    } finally {
      assign.mockRestore();
    }
    expect(container.textContent).toBe("What I started typing");
    expect(app.confirmed).toEqual([]);
    expect(submissions).toEqual([]);
  });

  test("a quick ask that waited starts in the next fresh New thread, which tells the app it took it", async () => {
    const app = desktopApp("Asked while signed out");
    await render(app.bridge, true);
    expect(container.textContent).toBe("Asked while signed out");
    expect(submissions).toEqual(["Asked while signed out"]);
    expect(app.confirmed).toEqual(["Asked while signed out"]);
    expect(app.waiting()).toBeNull();
  });

  test("an untouched New thread loads fresh to start a quick ask, taking nothing itself", async () => {
    const app = desktopApp();
    await render(app.bridge, true);
    const takesBefore = app.takes();
    const assign = spyOn(window.location, "assign").mockImplementation(() => {});
    try {
      await app.send("Start this from the shortcut");
      expect(assign.mock.calls).toEqual([["/agent/new"]]);
    } finally {
      assign.mockRestore();
    }
    expect(app.takes()).toBe(takesBefore);
    expect(app.waiting()).toBe("Start this from the shortcut");
    expect(container.textContent).toBe("");
  });

  test("a page leaving to start a quick ask takes nothing from a read still on its way", async () => {
    const app = desktopApp();
    const reply = app.delayTake();
    await render(app.bridge, false);
    const assign = spyOn(window.location, "assign").mockImplementation(() => {});
    try {
      await app.send("Start this from the shortcut");
      expect(assign.mock.calls).toEqual([["/agent/new"]]);
      await reply("Start this from the shortcut");
    } finally {
      assign.mockRestore();
    }
    expect(app.confirmed).toEqual([]);
    expect(app.waiting()).toBe("Start this from the shortcut");
    expect(container.textContent).toBe("");
  });

  test("a page that starts to unload, such as on View > Reload, never confirms a read still on its way", async () => {
    const app = desktopApp();
    const reply = app.delayTake();
    await render(app.bridge, false);
    await settle(() => window.dispatchEvent(new Event("beforeunload")));
    await reply("Asked before the reload");
    expect(app.confirmed).toEqual([]);
    expect(app.waiting()).toBe("Asked before the reload");
    expect(submissions).toEqual([]);
  });

  test("activity before New thread was ready (typing into the server-rendered box) counts as touched", async () => {
    const app = desktopApp("Waiting quick ask");
    const page = <StrictMode><Harness bridge={app.bridge} ready={true} /></StrictMode>;
    await beforeDeadline(act(async () => root.unmount()));
    container.innerHTML = renderToString(page);
    Object.defineProperty(navigator, "userActivation", { value: { hasBeenActive: true }, configurable: true });
    try {
      await beforeDeadline(act(async () => {
        root = hydrateRoot(container, page);
        await new Promise((resolve) => setTimeout(resolve, 0));
      }));
    } finally {
      delete (navigator as { userActivation?: unknown }).userActivation;
    }
    expect(app.takes()).toBe(0);
    expect(app.confirmed).toEqual([]);
    expect(app.waiting()).toBe("Waiting quick ask");
    expect(submissions).toEqual([]);
  });

  test("touching New thread before the composer is ready stops the automatic send", async () => {
    const app = desktopApp("Start this from the shortcut");
    await render(app.bridge, false);
    expect(container.textContent).toBe("Start this from the shortcut");
    // A file dropped, a repository picked or a menu opened while the composer was getting ready.
    await settle(() => window.dispatchEvent(new Event("pointerdown")));
    await render(app.bridge, true);
    expect(submissions).toEqual([]);
  });

  test("a New thread opened from a link with a query string takes nothing", async () => {
    const app = desktopApp("Waiting quick ask");
    window.history.replaceState(null, "", "/agent/new?fork=thread-1");
    try {
      await render(app.bridge, true);
    } finally {
      window.history.replaceState(null, "", "/agent/new");
    }
    expect(app.takes()).toBe(0);
    expect(container.textContent).toBe("");
    expect(app.waiting()).toBe("Waiting quick ask");
    expect(submissions).toEqual([]);
  });

  test("a reply that lands after New thread closed is not confirmed, so the app keeps it", async () => {
    const app = desktopApp();
    const reply = app.delayTake();
    await render(app.bridge, false);
    await beforeDeadline(act(async () => root.unmount()));
    await reply("Reply after the page closed");
    expect(app.confirmed).toEqual([]);
    expect(app.waiting()).toBe("Reply after the page closed");

    container.remove();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  test("keeps the quick ask text and cancels automatic submission after a manual submit starts", async () => {
    const bridge = {
      version: "0.0.5",
      platform: "darwin" as const,
      connectRunner: async () => {},
      runnerStatus: async () => ({ state: "online" as const }),
      openExternal: () => {},
      takeQuickAsk: async () => "Submit this once",
    };
    await render(bridge, false);
    await beforeDeadline(act(async () => setManualSubmitting(true)));
    await render(bridge, true);
    expect(container.textContent).toBe("Submit this once");
    expect(submissions).toEqual([]);
  });

  test("an older bridge and a failed bridge leave the composer alone", async () => {
    const oldBridge: UseAgentDesktopBridge = {
      version: "0.0.4",
      platform: "linux",
      connectRunner: async () => {},
      runnerStatus: async () => ({ state: "offline" }),
      openExternal: () => {},
    };
    await render(oldBridge, true);
    expect(container.textContent).toBe("");
    expect(submissions).toEqual([]);

    await beforeDeadline(act(async () => root.unmount()));
    container.remove();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await render({ ...oldBridge, takeQuickAsk: async () => { throw new Error("closed"); } }, true);
    expect(container.textContent).toBe("");
    expect(submissions).toEqual([]);
  });
});
