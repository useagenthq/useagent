import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { StrictMode, useState } from "react";
import type { UseAgentDesktopBridge } from "@/components/runners/desktop-bridge";
import { useQuickAskPrompt, useSubmitQuickAsk } from "./use-quick-ask";

if (typeof window === "undefined") GlobalRegistrator.register({ url: "http://localhost:3000/agent/new" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");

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

  test("a late reply keeps what the person typed meanwhile, adds the quick ask, and sends nothing", async () => {
    const { promise: reply, resolve: answer } = Promise.withResolvers<string | null>();
    const bridge = {
      version: "0.0.5",
      platform: "darwin" as const,
      connectRunner: async () => {},
      runnerStatus: async () => ({ state: "online" as const }),
      openExternal: () => {},
      takeQuickAsk: () => reply,
    };
    await render(bridge, false);
    await beforeDeadline(act(async () => editPrompt("What I started typing")));
    await beforeDeadline(act(async () => {
      answer("Shortcut text");
      await new Promise((resolve) => setTimeout(resolve, 0));
    }));
    await render(bridge, true);
    expect(container.textContent).toBe("What I started typing\n\nShortcut text");
    expect(submissions).toEqual([]);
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
