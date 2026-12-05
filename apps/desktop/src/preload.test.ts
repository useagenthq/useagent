import { expect, mock, test } from "bun:test";

const exposed: Array<[string, Record<string, unknown>]> = [];
const invocations: unknown[][] = [];
const sends: unknown[][] = [];
const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
mock.module("electron", () => ({
  contextBridge: { exposeInMainWorld: (name: string, api: Record<string, unknown>) => exposed.push([name, api]) },
  ipcRenderer: {
    invoke: (...args: unknown[]) => {
      invocations.push(args);
      if (args[0] === "useagent-desktop:take-quick-ask") return Promise.resolve("Start from quick ask");
      return Promise.resolve(args[0] === "useagent-desktop:runner-status" ? { state: "online", detail: "Ready", progress: 1 } : undefined);
    },
    send: (...args: unknown[]) => sends.push(args),
    on: (channel: string, listener: (...args: unknown[]) => void) => {
      listeners.set(channel, (listeners.get(channel) ?? new Set()).add(listener));
    },
    removeListener: (channel: string, listener: (...args: unknown[]) => void) => {
      listeners.get(channel)?.delete(listener);
    },
  },
}));

test("preload exposes only the frozen desktop bridge", async () => {
  process.argv.push("--useagent-version=0.0.5");
  await import("./preload");
  process.argv.pop();

  expect(exposed).toHaveLength(1);
  expect(exposed[0]![0]).toBe("useagentDesktop");
  const api = exposed[0]![1] as {
    version: string;
    platform: string;
    connectRunner(token: string): Promise<void>;
    runnerStatus(): Promise<unknown>;
    openExternal(url: string): void;
    takeQuickAsk(): Promise<unknown>;
    confirmQuickAsk(text: string): void;
    onQuickAsk(listener: () => void): () => void;
  };
  expect(Object.keys(api).sort()).toEqual([
    "confirmQuickAsk",
    "connectRunner",
    "onQuickAsk",
    "openExternal",
    "platform",
    "runnerStatus",
    "takeQuickAsk",
    "version",
  ]);
  expect(api.version).toBe("0.0.5");
  await api.connectRunner("secret-token");
  expect(await api.runnerStatus()).toEqual({ state: "online", detail: "Ready", progress: 1 });
  expect(await api.takeQuickAsk()).toBe("Start from quick ask");
  api.openExternal("https://docs.example");
  api.confirmQuickAsk("Start from quick ask");
  expect(invocations).toEqual([
    ["useagent-desktop:connect-runner", "secret-token"],
    ["useagent-desktop:runner-status"],
    ["useagent-desktop:take-quick-ask"],
  ]);
  expect(sends).toEqual([
    ["useagent-desktop:open-external", "https://docs.example"],
    ["useagent-desktop:confirm-quick-ask", "Start from quick ask"],
  ]);
});

test("the page hears that a quick ask is waiting, without the event, until it stops listening", () => {
  const api = exposed[0]![1] as { onQuickAsk(listener: (...args: unknown[]) => void): () => void };
  const heard: unknown[][] = [];
  const stop = api.onQuickAsk((...args) => heard.push(args));
  const waiting = () => {
    for (const listener of listeners.get("useagent-desktop:quick-ask-waiting") ?? []) listener({ sender: "hidden" });
  };
  waiting();
  expect(heard).toEqual([[]]);
  stop();
  waiting();
  expect(heard).toEqual([[]]);
  expect(listeners.get("useagent-desktop:quick-ask-waiting")?.size).toBe(0);
});
