import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  quickAskReady,
  quickAskSelectionSettled,
  takeQuickAskText,
  type QuickAskReadyState,
  type QuickAskSelectionState,
} from "./quick-ask-readiness";

async function beforeDeadline<T>(promise: Promise<T>): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_resolve, reject) => setTimeout(() => reject(new Error("test deadline exceeded")), 1_000)),
  ]);
}

describe("quick ask composer readiness", () => {
  const ready: QuickAskReadyState = {
    engineConfigLoaded: true,
    keysKnown: true,
    freeModelSettled: true,
    bridgeStateSet: true,
    runLocationSettled: true,
    catalogSelectionSettled: true,
  };

  test("is ready only when every composer decision is settled", () => {
    expect(quickAskReady(ready)).toBe(true);
    for (const condition of Object.keys(ready) as Array<keyof QuickAskReadyState>) {
      expect(quickAskReady({ ...ready, [condition]: false }), condition).toBe(false);
    }
  });

  test("a Local run waits on this machine's logins, never on the cloud key reads", () => {
    // The composer owns a router and a capability catalog, so its wiring is read, not rendered.
    const composer = readFileSync(new URL("./new-task-composer.tsx", import.meta.url), "utf8");
    expect(composer).toContain("const localLoginsKnown = useLocalLoginsKnown();");
    expect(composer).toContain("keysKnown: onMachine ? localLoginsKnown : startFree.known,");
  });

  test("takes valid text once through an available bridge method", async () => {
    let calls = 0;
    expect(await beforeDeadline(takeQuickAskText(async () => { calls += 1; return "Start this thread"; }))).toBe("Start this thread");
    expect(calls).toBe(1);
  });

  test("older bridges, empty replies, invalid replies, and bridge errors have no quick ask", async () => {
    expect(await beforeDeadline(takeQuickAskText(undefined))).toBeNull();
    expect(await beforeDeadline(takeQuickAskText(async () => null))).toBeNull();
    expect(await beforeDeadline(takeQuickAskText(async () => "  "))).toBeNull();
    expect(await beforeDeadline(takeQuickAskText(async () => 42 as never))).toBeNull();
    expect(await beforeDeadline(takeQuickAskText(async () => { throw new Error("old desktop closed"); }))).toBeNull();
  });
});

describe("quick ask model selection readiness", () => {
  const selection: QuickAskSelectionState = {
    freeModel: "openrouter/free",
    modelPicked: false,
    lockedBy: "openai",
    engine: "codex",
    model: "gpt-5",
    resolvedEngine: "codex",
    selectableModelValues: ["gpt-5"],
  };

  test("settles free model selection when no fallback is needed", () => {
    expect(quickAskSelectionSettled({ ...selection, freeModel: null }).freeModelSettled).toBe(true);
  });

  test("settles free model selection for a person's unlocked pick", () => {
    expect(quickAskSelectionSettled({ ...selection, modelPicked: true, lockedBy: null }).freeModelSettled).toBe(true);
  });

  test("settles free model selection after applying the fallback", () => {
    expect(quickAskSelectionSettled({
      ...selection,
      engine: "opencode",
      model: "openrouter/free",
      resolvedEngine: "opencode",
    }).freeModelSettled).toBe(true);
  });

  test("keeps free model selection unsettled before the fallback applies", () => {
    expect(quickAskSelectionSettled(selection).freeModelSettled).toBe(false);
  });

  test("settles an empty catalog after engine resolution", () => {
    expect(quickAskSelectionSettled({ ...selection, selectableModelValues: [] }).catalogSelectionSettled).toBe(true);
  });

  test("settles a catalog containing the selected model", () => {
    expect(quickAskSelectionSettled(selection).catalogSelectionSettled).toBe(true);
  });

  test("keeps catalog selection unsettled for an unresolved engine", () => {
    expect(quickAskSelectionSettled({ ...selection, resolvedEngine: "opencode" }).catalogSelectionSettled).toBe(false);
    expect(quickAskSelectionSettled({ ...selection, resolvedEngine: null }).catalogSelectionSettled).toBe(false);
  });

  test("keeps catalog selection unsettled when the model is not selectable", () => {
    expect(quickAskSelectionSettled({ ...selection, selectableModelValues: ["gpt-4.1"] }).catalogSelectionSettled).toBe(false);
  });
});
