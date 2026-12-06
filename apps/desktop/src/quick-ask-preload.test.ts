import { expect, mock, test } from "bun:test";

const sends: unknown[][] = [];
const invokes: unknown[][] = [];
const listeners = new Map<string, (...args: unknown[]) => void>();
let exposedName: string | undefined;
let exposedApi: Record<string, (...args: never[]) => unknown> | undefined;

mock.module("electron", () => ({
  contextBridge: {
    exposeInMainWorld: (name: string, api: Record<string, (...args: never[]) => unknown>) => {
      exposedName = name;
      exposedApi = api;
    },
  },
  ipcRenderer: {
    send: (...args: unknown[]) => sends.push(args),
    invoke: async (...args: unknown[]) => {
      invokes.push(args);
      return true;
    },
    on: (channel: string, listener: (...args: unknown[]) => void) => listeners.set(channel, listener),
  },
}));

await import("./quick-ask-preload");

test("quick ask preload exposes only submit, close, draftStarted, onOpen and onTaken on its own bridge", async () => {
  expect(exposedName).toBe("useagentQuickAsk");
  expect(Object.keys(exposedApi ?? {}).sort()).toEqual(["close", "draftStarted", "onOpen", "onTaken", "submit"]);
  // New thread took the quick ask: the window hears its text, without the event.
  const taken: unknown[][] = [];
  exposedApi?.onTaken?.(((...args: unknown[]) => { taken.push(args); }) as never);
  listeners.get("useagent-desktop:quick-ask-taken")?.({ hidden: "event" }, "Ask this");
  expect(taken).toEqual([["Ask this"]]);
  // Submit asks the main process and answers whether it accepted the text.
  expect(await exposedApi?.submit?.("Ask this" as never)).toBe(true);
  exposedApi?.close?.();
  // A new draft started: the main process hears only that, never the text.
  exposedApi?.draftStarted?.();
  let openCalls = 0;
  exposedApi?.onOpen?.((() => { openCalls += 1; }) as never);
  listeners.get("useagent-desktop:quick-ask-open")?.({ hidden: "event" });
  expect(openCalls).toBe(1);
  expect(invokes).toEqual([["useagent-desktop:quick-ask-submit", "Ask this"]]);
  expect(sends).toEqual([["useagent-desktop:quick-ask-close"], ["useagent-desktop:quick-ask-draft-started"]]);
});
