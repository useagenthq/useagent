import { describe, expect, test } from "bun:test";
import {
  DaytonaAuthenticationError,
  DaytonaForbiddenError,
  DaytonaNotFoundError,
  DaytonaRateLimitError,
  DaytonaServiceUnavailableError,
} from "@daytona/sdk";
import { BoxApiError } from "@useagent/sandbox-box";
import { SandboxNotFoundError } from "@useagent/sandbox-contract";
import { readFileSync } from "node:fs";
import { acquireThreadSandbox, resolveRetainedSandbox, reviveRetainedSandbox, RetainedSandboxRuntimeMismatchError, sandboxHasRequiredLabels } from "./thread-sandbox";
import type { EngineRunContext } from "./types";
import type { SandboxHandle } from "../sandboxes/provider";
import {
  MachineNotConnectedError,
  PersonalSandboxConnectionUnavailableError,
  sandboxBindingExpectation,
  type SandboxBinding,
} from "../sandboxes/binding";
import { forgetLiveThreadSandbox, rememberLiveThreadSandbox } from "./sandbox-runtime";
import { classifyTurnFailure } from "./turn-failure-classification";
import { memoryRepoSnapshotStore } from "../sandboxes/repo-snapshots";

function boundedTestClock(limitMs = 10_000): {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  advance: (ms: number) => void;
  elapsed: () => number;
} {
  let elapsed = 0;
  const advance = (ms: number) => {
    elapsed += ms;
    if (elapsed > limitMs) throw new Error("test deadline exceeded");
  };
  return {
    now: () => elapsed,
    sleep: async (ms) => { advance(ms); },
    advance,
    elapsed: () => elapsed,
  };
}

function within<T>(promise: Promise<T>, limitMs: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), limitMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

describe("shared thread sandbox lease", () => {
  test("uses plain startup labels without exposing a retained sandbox id", async () => {
    const steps: unknown[] = [];
    const retained = {
      id: "1a2b3c4d-internal-sandbox",
      state: "paused",
      start: async () => {},
    } as unknown as SandboxHandle;
    const binding = {
      kind: "cube",
      provider: { get: async () => retained },
    } as unknown as SandboxBinding;
    await reviveRetainedSandbox(
      {
        threadId: "thread-retained",
        orgId: "org",
        emit: async (step: unknown) => { steps.push(step); return undefined; },
      } as unknown as EngineRunContext,
      retained.id,
      { chip: "runtime:codex" },
      {
        threadBinding: async () => binding,
        sandboxBinding: async () => binding,
        credentialsCurrent: async () => true,
      },
    );
    expect(steps).toEqual([{
      kind: "task",
      label: "Waking up this task's computer…",
      chip: "runtime:codex",
    }]);
    expect(JSON.stringify(steps)).not.toContain("1a2b3c4d");

    steps.length = 0;
    const fresh = {
      id: "fresh-computer",
      state: "started",
      cpu: 64,
      memory: 256,
      delete: async () => {},
    } as unknown as SandboxHandle;
    const freshBinding = {
      kind: "local",
      credential: "user",
      snapshot: null,
      userId: "owner",
      logins: [],
      provider: { create: async () => fresh },
    } as unknown as SandboxBinding;
    await acquireThreadSandbox(
      {
        runId: "run-fresh",
        threadId: null,
        orgId: "org",
        emit: async (step: unknown) => { steps.push(step); return undefined; },
      } as unknown as EngineRunContext,
      { snapshot: "unused", chip: "runtime:opencode", warmPool: false },
      {
        retained: async () => null,
        bindingForThread: async () => freshBinding,
        bindingForRun: async () => freshBinding,
        persist: async () => {},
      },
    );
    expect(steps).toEqual([{
      kind: "task",
      label: "Starting a computer for this task…",
      chip: "runtime:opencode",
    }]);
  });

  test("a collaborator's reply on a thread placed on a machine reuses the retained sandbox without being asked for a machine of their own", async () => {
    const retainedSandbox = { id: "local:rn_a:c1", state: "started", cpu: 64, memory: 256, labels: {} } as unknown as SandboxHandle;
    const machine: SandboxBinding = { kind: "local", provider: {} as SandboxBinding["provider"], snapshot: null, credential: "user", userId: "owner", logins: [] };
    const ctx = { runId: "run-b", threadId: "thread-a", orgId: "org", userId: "collaborator", runLocation: "local", emit: async () => undefined } as unknown as EngineRunContext;
    let fresh = 0;
    const persisted: unknown[] = [];
    const dependencies = {
      retained: async () => ({ sandbox: retainedSandbox, binding: machine }),
      bindingForThread: async (): Promise<SandboxBinding> => { throw new Error("no fence on this run"); },
      bindingForRun: async (): Promise<SandboxBinding> => { fresh++; throw new MachineNotConnectedError(); },
      persist: async (runId: string, sandboxId: string, record: unknown) => { persisted.push([runId, sandboxId, record]); },
    };
    try {
      const lease = await acquireThreadSandbox(ctx, { snapshot: "snap", chip: "runtime:codex" }, dependencies);
      expect(lease.sandbox).toBe(retainedSandbox);
      expect(lease.binding).toBe(machine);
      expect(lease.reused).toBe(true);
      expect(fresh).toBe(0);
      expect(persisted).toEqual([["run-b", "local:rn_a:c1", { kind: "local", credential: "user" }]]);
      // With nothing retained the thread's choice is asked of the collaborator and fails plainly, never the cloud.
      await expect(acquireThreadSandbox(ctx, { snapshot: "snap", chip: "runtime:codex" }, { ...dependencies, retained: async () => null }))
        .rejects.toBeInstanceOf(MachineNotConnectedError);
      expect(fresh).toBe(1);
    } finally {
      forgetLiveThreadSandbox("thread-a", retainedSandbox.id);
    }
  });

  test("constrained revival verifies owner and connection before lookup and bypasses ID-only cache", async () => {
    let lookedUp = 0;
    const fresh = { id: "pinned", state: "started" } as SandboxHandle;
    const provider = {
      connectionFingerprint: "1".repeat(64),
      get: async () => { lookedUp++; return fresh; },
    } as unknown as SandboxBinding["provider"];
    const original: SandboxBinding = {
      kind: "cube", provider, snapshot: null, credential: "env", userId: null, logins: [],
    };
    const expected = sandboxBindingExpectation(original, "org", fresh.id);
    for (const changed of [
      { binding: { ...original, kind: "daytona" as const }, expected },
      { binding: { ...original, credential: "user" as const, userId: "owner", connectionUpdatedAt: "2026-09-07T00:00:00Z" }, expected },
      { binding: original, expected: { ...expected, ownerOrgId: "another-org" } },
      { binding: { ...original, provider: { ...provider, connectionFingerprint: "2".repeat(64) } }, expected },
    ]) {
      await expect(reviveRetainedSandbox(
        { threadId: "pinned-thread", orgId: "org", expectedSandbox: changed.expected } as EngineRunContext,
        fresh.id, { chip: "runtime:codex" },
        { threadBinding: async () => changed.binding, sandboxBinding: async () => changed.binding, credentialsCurrent: async () => true },
      )).rejects.toThrow("accepted sandbox binding");
    }
    expect(lookedUp).toBe(0);
    rememberLiveThreadSandbox("pinned-thread", { ...fresh } as SandboxHandle);
    try {
      const result = await reviveRetainedSandbox(
        { threadId: "pinned-thread", orgId: "org", expectedSandbox: expected } as EngineRunContext,
        fresh.id, { chip: "runtime:codex" },
        { threadBinding: async () => original, sandboxBinding: async () => original, credentialsCurrent: async () => true },
      );
      expect(result.sandbox).toBe(fresh);
      expect(lookedUp).toBe(1);
    } finally {
      forgetLiveThreadSandbox("pinned-thread", fresh.id);
    }
    const personal = { ...original, credential: "user" as const, userId: "owner", connectionUpdatedAt: "2026-09-07T00:00:00Z" };
    expect(sandboxBindingExpectation(personal, "org", fresh.id).credentialGeneration)
      .not.toBe(sandboxBindingExpectation({ ...personal, connectionUpdatedAt: "2026-09-07T01:00:00Z" }, "org", fresh.id).credentialGeneration);
  });

  test("a constrained run rejects missing, replaced, or deleted retained sandboxes without fallback", async () => {
    for (const mapped of [null, "replacement", "expected"]) {
      let revivals = 0;
      let forgotten = 0;
      await expect(resolveRetainedSandbox(
        {
          threadId: "expected-thread", orgId: "org",
          expectedSandbox: {
            version: 1, sandboxId: "expected", provider: "cube", credential: "env",
            ownerOrgId: "org", ownerUserId: null, credentialGeneration: "a".repeat(64),
          },
        } as EngineRunContext,
        { snapshot: "native", chip: "runtime:codex" },
        {
          getSandboxId: async () => mapped,
          revive: async () => { revivals++; throw new SandboxNotFoundError(); },
          forget: () => { forgotten++; },
        },
      )).rejects.toThrow("accepted sandbox binding");
      expect(revivals).toBe(mapped === "expected" ? 1 : 0);
      expect(forgotten).toBe(0);
    }
  });

  test("persists the run mapping before returning a sandbox to an engine", () => {
    const source = readFileSync(new URL("./thread-sandbox.ts", import.meta.url), "utf8");
    const persist = source.indexOf("await persistSandboxBeforeExecution({");
    const returned = source.indexOf("return {\n    sandbox,");
    expect(persist).toBeGreaterThan(0);
    expect(returned).toBeGreaterThan(persist);
  });

  test("preserves files and mapping when retained credentials require migration", async () => {
    const files = new Map([["draft.txt", "unpublished work"]]);
    let forgotten = 0;
    let deleted = 0;
    const sandbox = {
      id: "credential-old", state: "started",
      delete: async () => { deleted++; files.clear(); },
    } as unknown as SandboxHandle;
    const binding = { kind: "cube", provider: { get: async () => sandbox } } as unknown as SandboxBinding;
    await expect(resolveRetainedSandbox(
      { threadId: "credential-thread", orgId: "org" } as EngineRunContext,
      { snapshot: "native", chip: "runtime:codex" },
      {
        getSandboxId: async () => sandbox.id,
        revive: (ctx, id, options) => reviveRetainedSandbox(ctx, id, options, {
          threadBinding: async () => binding,
          sandboxBinding: async () => binding,
          credentialsCurrent: async () => false,
        }),
        forget: () => { forgotten++; },
      },
    )).rejects.toThrow("credential-isolation");
    expect(deleted).toBe(0);
    expect(forgotten).toBe(0);
    expect(files.get("draft.txt")).toBe("unpublished work");
  });

  test("a started retained sandbox's warm checks start alongside its credential check, a paused one's never", async () => {
    const events: string[] = [];
    const credentials = Promise.withResolvers<boolean>();
    const started = { id: "warm-started", state: "started" } as unknown as SandboxHandle;
    const paused = { id: "warm-paused", state: "paused", start: async () => { events.push("resumed"); } } as unknown as SandboxHandle;
    const reviveOne = (sandbox: SandboxHandle, credentialsCurrent: () => Promise<boolean>) => {
      const binding = { kind: "cube", provider: { get: async () => sandbox } } as unknown as SandboxBinding;
      return reviveRetainedSandbox(
        { threadId: `thread-${sandbox.id}`, orgId: "org", emit: async () => undefined } as unknown as EngineRunContext,
        sandbox.id,
        { chip: "runtime:codex", onStarted: (warm, warmBinding) => events.push(`warm:${warm.id}:${warmBinding.kind}`) },
        { threadBinding: async () => binding, sandboxBinding: async () => binding, credentialsCurrent },
      );
    };

    const revived = reviveOne(started, () => {
      events.push("credentials");
      return credentials.promise;
    });
    await Bun.sleep(0);
    // The warm checks are issued before the credential check has decided.
    expect(events).toEqual(["warm:warm-started:cube", "credentials"]);
    credentials.resolve(true);
    expect((await revived).sandbox).toBe(started);

    events.length = 0;
    await reviveOne(paused, async () => true);
    expect(events).toEqual(["resumed"]);
  });

  test("waits for stopping to settle, wakes the computer once, and continues", async () => {
    const clock = boundedTestClock();
    const events: string[] = [];
    let reads = 0;
    let starts = 0;
    const provider = {
      get: async () => {
        reads += 1;
        return {
          id: "stop-sandbox",
          state: reads === 1 ? "stopping" : "stopped",
          start: async () => { starts += 1; events.push("started"); },
        } as unknown as SandboxHandle;
      },
    } as unknown as SandboxBinding["provider"];
    const binding = { kind: "daytona", provider } as unknown as SandboxBinding;

    const result = await reviveRetainedSandbox(
      {
        threadId: "thread-stopping",
        orgId: "org",
        signal: new AbortController().signal,
        emit: async (event: { kind: string; label: string; chip: string | null }) => { events.push(`${event.kind}:${event.label}:${event.chip}`); },
      } as unknown as EngineRunContext,
      "stop-sandbox",
      { chip: "runtime:codex", onResume: () => { events.push("resumed"); } },
      {
        threadBinding: async () => binding,
        sandboxBinding: async () => binding,
        credentialsCurrent: async () => { events.push("continued"); return true; },
        now: clock.now,
        sleep: clock.sleep,
      },
    );

    expect(result.sandbox.state).toBe("stopped");
    expect(reads).toBe(2);
    expect(starts).toBe(1);
    expect(clock.elapsed()).toBe(1_000);
    expect(events).toEqual([
      "task:Waiting for this task's computer to be ready…:runtime:codex",
      "task:Waking up this task's computer…:runtime:codex",
      "started",
      "resumed",
      "continued",
    ]);
  });

  test("waits for starting to settle and uses the started sandbox without resuming it", async () => {
    const clock = boundedTestClock();
    let reads = 0;
    let starts = 0;
    const events: string[] = [];
    const provider = {
      get: async () => {
        reads += 1;
        return {
          id: "starting-sandbox",
          state: reads === 1 ? "starting" : "started",
          start: async () => { starts += 1; },
        } as unknown as SandboxHandle;
      },
    } as unknown as SandboxBinding["provider"];
    const binding = { kind: "daytona", provider } as unknown as SandboxBinding;

    const result = await reviveRetainedSandbox(
      { threadId: "thread-starting", orgId: "org", emit: async () => { events.push("emitted"); } } as unknown as EngineRunContext,
      "starting-sandbox",
      { chip: "runtime:codex", onStarted: () => { events.push("used"); } },
      {
        threadBinding: async () => binding,
        sandboxBinding: async () => binding,
        credentialsCurrent: async () => { events.push("continued"); return true; },
        now: clock.now,
        sleep: clock.sleep,
      },
    );

    expect(result.sandbox.state).toBe("started");
    expect(reads).toBe(2);
    expect(starts).toBe(0);
    expect(events).toEqual(["emitted", "used", "continued"]);
  });

  test("waits for a Box pending state to settle and uses the started sandbox", async () => {
    const clock = boundedTestClock();
    let reads = 0;
    let starts = 0;
    const provider = {
      get: async () => {
        reads += 1;
        return {
          id: "box-pending-sandbox",
          state: reads === 1 ? "pending" : "started",
          start: async () => { starts += 1; },
        } as unknown as SandboxHandle;
      },
    } as unknown as SandboxBinding["provider"];
    const binding = { kind: "box", provider } as unknown as SandboxBinding;

    const result = await reviveRetainedSandbox(
      { threadId: "thread-box-pending", orgId: "org", emit: async () => undefined } as unknown as EngineRunContext,
      "box-pending-sandbox",
      { chip: "runtime:codex" },
      {
        threadBinding: async () => binding,
        sandboxBinding: async () => binding,
        credentialsCurrent: async () => true,
        now: clock.now,
        sleep: clock.sleep,
      },
    );

    expect(result.sandbox.state).toBe("started");
    expect(reads).toBe(2);
    expect(starts).toBe(0);
    expect(clock.elapsed()).toBe(1_000);
  });

  test("waits for archiving to settle and resumes the archived sandbox", async () => {
    const clock = boundedTestClock();
    let reads = 0;
    let starts = 0;
    const provider = {
      get: async () => {
        reads += 1;
        return {
          id: "archiving-sandbox",
          state: reads === 1 ? "archiving" : "archived",
          start: async () => { starts += 1; },
        } as unknown as SandboxHandle;
      },
    } as unknown as SandboxBinding["provider"];
    const binding = { kind: "daytona", provider } as unknown as SandboxBinding;

    await reviveRetainedSandbox(
      { threadId: "thread-archiving", orgId: "org", emit: async () => undefined } as unknown as EngineRunContext,
      "archiving-sandbox",
      { chip: "runtime:codex" },
      {
        threadBinding: async () => binding,
        sandboxBinding: async () => binding,
        credentialsCurrent: async () => true,
        now: clock.now,
        sleep: clock.sleep,
      },
    );

    expect(reads).toBe(2);
    expect(starts).toBe(1);
  });

  test("waits for restoring to settle and resumes the paused sandbox", async () => {
    const clock = boundedTestClock();
    let reads = 0;
    let starts = 0;
    const provider = {
      get: async () => {
        reads += 1;
        return {
          id: "restoring-sandbox",
          state: reads === 1 ? "restoring" : "paused",
          start: async () => { starts += 1; },
        } as unknown as SandboxHandle;
      },
    } as unknown as SandboxBinding["provider"];
    const binding = { kind: "daytona", provider } as unknown as SandboxBinding;

    await reviveRetainedSandbox(
      { threadId: "thread-restoring", orgId: "org", emit: async () => undefined } as unknown as EngineRunContext,
      "restoring-sandbox",
      { chip: "runtime:codex" },
      {
        threadBinding: async () => binding,
        sandboxBinding: async () => binding,
        credentialsCurrent: async () => true,
        now: clock.now,
        sleep: clock.sleep,
      },
    );

    expect(reads).toBe(2);
    expect(starts).toBe(1);
  });

  test("waits for every Daytona transitional sandbox state passed through by the provider", async () => {
    for (const state of ["creating", "resizing", "pulling_snapshot", "pending_build", "building_snapshot", "snapshotting", "forking", "pausing", "resuming"]) {
      const clock = boundedTestClock();
      let reads = 0;
      const emitted: string[] = [];
      const provider = {
        get: async () => ({
          id: `${state}-sandbox`,
          state: ++reads === 1 ? state : "started",
        }) as unknown as SandboxHandle,
      } as unknown as SandboxBinding["provider"];
      const binding = { kind: "daytona", provider } as unknown as SandboxBinding;

      const result = await reviveRetainedSandbox(
        {
          threadId: `thread-${state}`,
          orgId: "org",
          emit: async (event: { label: string }) => { emitted.push(event.label); },
        } as unknown as EngineRunContext,
        `${state}-sandbox`,
        { chip: "runtime:codex" },
        {
          threadBinding: async () => binding,
          sandboxBinding: async () => binding,
          credentialsCurrent: async () => true,
          now: clock.now,
          sleep: clock.sleep,
        },
      );

      expect(result.sandbox.state).toBe("started");
      expect(reads).toBe(2);
      expect(clock.elapsed()).toBe(1_000);
      expect(emitted).toEqual(["Waiting for this task's computer to be ready…"]);
    }
  });

  test("reports terminal and missing states plainly with a next step", async () => {
    for (const [state, message] of [
      ["error", "The thread's computer is in an error state and can't be resumed. Start a new thread to continue."],
      ["build_failed", "The thread's computer is in a build failed state and can't be resumed. Start a new thread to continue."],
      ["destroyed", "The thread's computer is in a destroyed state and can't be resumed. Start a new thread to continue."],
      ["destroying", "The thread's computer is in a destroying state and can't be resumed. Start a new thread to continue."],
      ["unknown", "The thread's computer is in an unknown state and can't be resumed. Start a new thread to continue."],
      [undefined, "The thread's computer is in an unknown state and can't be resumed. Start a new thread to continue."],
    ] as const) {
      const sandbox = { id: "failed-sandbox", state } as unknown as SandboxHandle;
      const binding = { kind: "daytona", provider: { get: async () => sandbox } } as unknown as SandboxBinding;
      const error = await reviveRetainedSandbox(
        { threadId: "thread-failed", orgId: "org" } as EngineRunContext,
        sandbox.id,
        { chip: "runtime:codex" },
        {
          threadBinding: async () => binding,
          sandboxBinding: async () => binding,
          credentialsCurrent: async () => true,
        },
      ).then(
        () => { throw new Error("expected revival to fail"); },
        (caught) => caught as Error,
      );

      expect(error.message).toBe(message);
      expect(error.message).not.toContain("unusable state");
      if (state === "error") {
        expect(classifyTurnFailure(error).summary).toBe("error: The thread's computer is in an error state and can't be resumed. Start a new thread to continue.");
      }
    }
  });

  test("reports an unrecognised sandbox state as unsupported by this version", async () => {
    for (const [state, message] of [
      ["hibernating", "The thread's computer is in a hibernating state that this version can't use yet. Try again in a minute."],
      ["offline", "The thread's computer is in an offline state that this version can't use yet. Try again in a minute."],
    ] as const) {
      const sandbox = { id: "future-sandbox", state } as unknown as SandboxHandle;
      const binding = { kind: "daytona", provider: { get: async () => sandbox } } as unknown as SandboxBinding;

      await expect(reviveRetainedSandbox(
        { threadId: "thread-future", orgId: "org" } as EngineRunContext,
        sandbox.id,
        { chip: "runtime:codex" },
        {
          threadBinding: async () => binding,
          sandboxBinding: async () => binding,
          credentialsCurrent: async () => true,
        },
      )).rejects.toThrow(message);
    }
  });

  test("bounds a Daytona sandbox that never settles and reports a plain retry message", async () => {
    const clock = boundedTestClock(60_000);
    let reads = 0;
    let starts = 0;
    let credentials = 0;
    const sandbox = {
      id: "stuck-sandbox",
      state: "pulling_snapshot",
      start: async () => { starts += 1; },
    } as unknown as SandboxHandle;
    const binding = {
      kind: "daytona",
      provider: { get: async () => { reads += 1; return sandbox; } },
    } as unknown as SandboxBinding;

    const error = await reviveRetainedSandbox(
      { threadId: "thread-stuck", orgId: "org", emit: async () => undefined } as unknown as EngineRunContext,
      sandbox.id,
      { chip: "runtime:codex" },
      {
        threadBinding: async () => binding,
        sandboxBinding: async () => binding,
        credentialsCurrent: async () => { credentials += 1; return true; },
        now: clock.now,
        sleep: clock.sleep,
      },
    ).then(
      () => { throw new Error("expected revival to time out"); },
      (caught) => caught as Error,
    );

    expect(error.message).toBe("The thread's computer is still pulling snapshot after 60 seconds. Try again in a minute.");
    expect(error.message).not.toContain("unusable state");
    expect(classifyTurnFailure(error).summary).toBe("error: The thread's computer is still pulling snapshot after 60 seconds. Try again in a minute.");
    expect(clock.elapsed()).toBe(60_000);
    expect(reads).toBe(60);
    expect(starts).toBe(0);
    expect(credentials).toBe(0);
  });

  test("bounds a provider re-read that never resolves and does not resume", async () => {
    const clock = boundedTestClock(60_000);
    const events: string[] = [];
    let reads = 0;
    let starts = 0;
    const sandbox = {
      id: "blocked-read",
      state: "stopping",
      start: async () => { starts += 1; },
    } as unknown as SandboxHandle;
    const binding = {
      kind: "daytona",
      provider: {
        get: async () => {
          reads += 1;
          if (reads === 1) return sandbox;
          return await new Promise<SandboxHandle>(() => {});
        },
      },
    } as unknown as SandboxBinding;

    const revival = reviveRetainedSandbox(
      {
        threadId: "thread-blocked-read",
        orgId: "org",
        emit: async (event: { label: string }) => { events.push(event.label); },
      } as unknown as EngineRunContext,
      sandbox.id,
      { chip: "runtime:codex" },
      {
        threadBinding: async () => binding,
        sandboxBinding: async () => binding,
        credentialsCurrent: async () => true,
        now: clock.now,
        sleep: clock.sleep,
        setTimer: (callback, ms) => setTimeout(() => { clock.advance(ms); callback(); }, 0),
        clearTimer: clearTimeout,
      },
    );
    const error = await within(revival, 1_000, "blocked read test deadline exceeded").then(
      () => { throw new Error("expected revival to time out"); },
      (caught) => caught as Error,
    );

    expect(error.message).toBe("The thread's computer is still stopping after 60 seconds. Try again in a minute.");
    expect(clock.elapsed()).toBe(60_000);
    expect(reads).toBe(2);
    expect(starts).toBe(0);
    expect(events).toEqual(["Waiting for this task's computer to be ready…"]);
    expect(events).not.toContain("Waking up this task's computer…");
  });

  test("aborting a provider re-read that never resolves rejects with the abort reason", async () => {
    const controller = new AbortController();
    const reason = new Error("run stopped during provider read");
    const events: string[] = [];
    let reads = 0;
    let starts = 0;
    const sandbox = {
      id: "aborted-read",
      state: "stopping",
      start: async () => { starts += 1; },
    } as unknown as SandboxHandle;
    const binding = {
      kind: "daytona",
      provider: {
        get: async () => {
          reads += 1;
          if (reads === 1) return sandbox;
          controller.abort(reason);
          return await new Promise<SandboxHandle>(() => {});
        },
      },
    } as unknown as SandboxBinding;

    const revival = reviveRetainedSandbox(
      {
        threadId: "thread-aborted-read",
        orgId: "org",
        signal: controller.signal,
        emit: async (event: { label: string }) => { events.push(event.label); },
      } as unknown as EngineRunContext,
      sandbox.id,
      { chip: "runtime:codex" },
      {
        threadBinding: async () => binding,
        sandboxBinding: async () => binding,
        credentialsCurrent: async () => true,
        now: () => 0,
        sleep: async () => undefined,
      },
    );
    await expect(within(revival, 1_000, "aborted read test deadline exceeded")).rejects.toBe(reason);

    expect(reads).toBe(2);
    expect(starts).toBe(0);
    expect(events).toEqual(["Waiting for this task's computer to be ready…"]);
    expect(events).not.toContain("Waking up this task's computer…");
  });

  test("aborting while a retained sandbox is settling stops before another read or resume", async () => {
    const controller = new AbortController();
    const reason = new Error("run stopped");
    const events: string[] = [];
    let reads = 0;
    let starts = 0;
    const sandbox = {
      id: "abort-sandbox",
      state: "stopping",
      start: async () => { starts += 1; },
    } as unknown as SandboxHandle;
    const binding = {
      kind: "daytona",
      provider: { get: async () => { reads += 1; return sandbox; } },
    } as unknown as SandboxBinding;

    const revival = reviveRetainedSandbox(
      {
        threadId: "thread-abort",
        orgId: "org",
        signal: controller.signal,
        emit: async (event: { label: string }) => { events.push(event.label); },
      } as unknown as EngineRunContext,
      sandbox.id,
      { chip: "runtime:codex" },
      {
        threadBinding: async () => binding,
        sandboxBinding: async () => binding,
        credentialsCurrent: async () => true,
        now: () => 0,
        sleep: async () => {
          controller.abort(reason);
          return await new Promise<void>(() => {});
        },
      },
    );
    await expect(within(revival, 1_000, "abort test deadline exceeded")).rejects.toBe(reason);

    expect(reads).toBe(1);
    expect(starts).toBe(0);
    expect(events).toEqual(["Waiting for this task's computer to be ready…"]);
    expect(events).not.toContain("Waking up this task's computer…");
  });

  test("aborting inside the wake-up emit stops before start", async () => {
    const controller = new AbortController();
    const reason = new Error("run stopped while resuming");
    const events: string[] = [];
    let starts = 0;
    const sandbox = {
      id: "resume-abort",
      state: "stopped",
      start: async () => { starts += 1; },
    } as unknown as SandboxHandle;
    const binding = {
      kind: "daytona",
      provider: { get: async () => sandbox },
    } as unknown as SandboxBinding;

    const revival = reviveRetainedSandbox(
      {
        threadId: "thread-resume-abort",
        orgId: "org",
        signal: controller.signal,
        emit: async (event: { label: string }) => {
          events.push(event.label);
          controller.abort(reason);
        },
      } as unknown as EngineRunContext,
      sandbox.id,
      { chip: "runtime:codex" },
      {
        threadBinding: async () => binding,
        sandboxBinding: async () => binding,
        credentialsCurrent: async () => true,
      },
    );
    await expect(within(revival, 1_000, "resume abort test deadline exceeded")).rejects.toBe(reason);

    expect(starts).toBe(0);
    expect(events).toEqual(["Waking up this task's computer…"]);
  });

  test("preserves retained mappings for revoked credentials, auth failures, and unknown errors", async () => {
    for (const error of [
      new PersonalSandboxConnectionUnavailableError("the personal connection was revoked"),
      new DaytonaAuthenticationError("authentication failed", 401),
      new DaytonaForbiddenError("access forbidden", 403),
      new BoxApiError(401, "unauthorized", "invalid credential"),
      new DaytonaRateLimitError("provider busy", 429),
      new DaytonaServiceUnavailableError("provider unavailable", 503),
      new Error("unknown transport failure"),
      // A typed 404 from credential validation is not proof that the physical sandbox is absent.
      new DaytonaNotFoundError("credential validation endpoint missing", 404),
    ]) {
      let forgotten = 0;
      await expect(resolveRetainedSandbox(
        { threadId: "thread-preserved" } as EngineRunContext,
        { snapshot: "native", chip: "runtime:codex" },
        {
          getSandboxId: async () => "retained-sandbox",
          revive: async () => { throw error; },
          forget: () => { forgotten += 1; },
        },
      )).rejects.toBe(error);
      expect(forgotten).toBe(0);
    }
  });

  test("forgets a retained mapping only after the provider proves physical absence", async () => {
    let forgotten = 0;
    await expect(resolveRetainedSandbox(
      { threadId: "thread-physical-missing", orgId: "org-1" } as EngineRunContext,
      { snapshot: "native", chip: "runtime:codex" },
      {
        getSandboxId: async () => "retained-sandbox",
        revive: async () => { throw new SandboxNotFoundError(); },
        forget: () => { forgotten += 1; },
      },
    )).resolves.toBeNull();
    expect(forgotten).toBe(1);
  });

  test("does not treat typed 404s from resume or credential probes as physical absence", async () => {
    for (const failurePoint of ["start", "credentials"] as const) {
      let forgotten = 0;
      const error = new DaytonaNotFoundError(`${failurePoint} probe file missing`, 404);
      const sandbox = {
        id: "retained-sandbox",
        state: failurePoint === "start" ? "stopped" : "started",
        start: async () => {
          if (failurePoint === "start") throw error;
        },
      } as unknown as SandboxHandle;
      const binding = {
        kind: "daytona",
        provider: { get: async () => sandbox },
      } as unknown as SandboxBinding;
      await expect(resolveRetainedSandbox(
        {
          threadId: "thread-probe-404",
          orgId: "org-1",
          emit: async () => undefined,
        } as unknown as EngineRunContext,
        { snapshot: "native", chip: "runtime:codex" },
        {
          getSandboxId: async () => sandbox.id,
          revive: (ctx, id, options) => reviveRetainedSandbox(ctx, id, options, {
            threadBinding: async () => binding,
            sandboxBinding: async () => binding,
            credentialsCurrent: async () => {
              if (failurePoint === "credentials") throw error;
              return true;
            },
          }),
          forget: () => { forgotten += 1; },
        },
      )).rejects.toBe(error);
      expect(forgotten).toBe(0);
    }
  });

  test("does not discard a retained workspace to satisfy a larger resource target", async () => {
    let deleted = 0;
    let forgotten = 0;
    const sandbox = { id: "small-retained", cpu: 2, memory: 4, delete: async () => { deleted++; } } as unknown as SandboxHandle;
    await expect(resolveRetainedSandbox(
      { threadId: "resource-thread" } as EngineRunContext,
      { snapshot: "native", chip: "runtime:codex", minimumResources: { cpu: 4, memory: 8 } },
      {
        getSandboxId: async () => sandbox.id,
        revive: async () => ({ sandbox, binding: { kind: "cube" } as SandboxBinding }),
        forget: () => { forgotten++; },
      },
    )).rejects.toThrow("resource upgrade");
    expect(deleted).toBe(0);
    expect(forgotten).toBe(0);
  });

  test("preserves unpublished workspace data on incompatible upgrade and rollback", async () => {
    const required = { "useagent.runtime": "useagent-runtime-v8" };
    expect(sandboxHasRequiredLabels({ labels: required }, required)).toBe(true);
    for (const generation of ["useagent-runtime-v7", "useagent-runtime-v9"]) {
      const files = new Map([["draft.txt", "unpublished work"]]);
      let deleted = 0;
      let forgotten = 0;
      const sandbox = {
        id: "retained-sandbox",
        labels: { "useagent.runtime": generation },
        delete: async () => { deleted++; files.clear(); },
      } as unknown as SandboxHandle;
      await expect(resolveRetainedSandbox(
        { threadId: "thread-preserved" } as EngineRunContext,
        { snapshot: "native", chip: "runtime:codex", requiredLabels: required },
        {
          getSandboxId: async () => sandbox.id,
          revive: async () => ({ sandbox, binding: { kind: "cube" } as SandboxBinding }),
          forget: () => { forgotten++; },
        },
      )).rejects.toBeInstanceOf(RetainedSandboxRuntimeMismatchError);
      expect(deleted).toBe(0);
      expect(forgotten).toBe(0);
      expect(files.get("draft.txt")).toBe("unpublished work");
    }
  });

  test("reuses a compatible retained workspace without replacing its identity", async () => {
    const sandbox = { id: "existing", labels: { "useagent.runtime": "useagent-runtime-v8" } } as unknown as SandboxHandle;
    const binding = { kind: "box" } as SandboxBinding;
    const result = await resolveRetainedSandbox(
      { threadId: "thread-preserved" } as EngineRunContext,
      { snapshot: "native", chip: "runtime:codex", requiredLabels: sandbox.labels },
      { getSandboxId: async () => sandbox.id, revive: async () => ({ sandbox, binding }), forget: () => {} },
    );
    expect(result?.sandbox).toBe(sandbox);
    expect(result?.binding).toBe(binding);
  });

  test("skips snapshot reuse when the selected repo has a pull-request resource", async () => {
    const store = memoryRepoSnapshotStore();
    const now = new Date();
    await store.insert({
      id: "snap-pr-1",
      orgId: "org",
      repo: "acme/widget",
      branch: "main",
      providerKind: "daytona",
      fingerprint: "fp-pr-1",
      providerSnapshotId: "snap-prov-pr-1",
      setupDurationMs: 1000,
      createdAt: now,
      expiresAt: new Date(now.getTime() + 86_400_000),
    });
    const createdSnapshotIds: Array<string | undefined> = [];
    const provider = {
      capabilities: { snapshots: true },
      create: async (opts?: { snapshotId?: string }) => {
        createdSnapshotIds.push(opts?.snapshotId);
        return {
          id: `sbx-${createdSnapshotIds.length}`,
          state: "started",
          cpu: 4,
          memory: 8,
          delete: async () => {},
        } as unknown as SandboxHandle;
      },
      createSnapshot: async (_sourceId: string, name: string) => ({ id: name, name, state: "active" as const }),
      deleteSnapshot: async () => {},
    } as unknown as SandboxBinding["provider"];
    const binding = {
      kind: "daytona",
      credential: "env",
      snapshot: "base-snap",
      userId: null,
      logins: [],
      provider,
    } as unknown as SandboxBinding;

    const lease = await acquireThreadSandbox(
      {
        runId: "run-pr",
        threadId: null,
        orgId: "org",
        repos: ["acme/widget:main"],
        resolvedResources: [
          {
            kind: "code.change",
            provider: "github",
            locator: {
              type: "github.pull_request",
              repository: "Acme/Widget",
              number: 42,
              revision: "0123456789abcdef0123456789abcdef01234567",
            },
            capabilities: ["change.read"],
            provenance: [],
          },
        ],
        emit: async () => undefined,
      } as unknown as EngineRunContext,
      { snapshot: "base-snap", chip: "runtime:codex", warmPool: false },
      {
        retained: async () => null,
        bindingForThread: async () => binding,
        bindingForRun: async () => binding,
        persist: async () => {},
        repoSnapshotStore: store,
      },
    );

    expect(lease.repoSnapshot).toBeUndefined();
    expect(createdSnapshotIds).toEqual([undefined]);
    expect(store.records.get("snap-pr-1")?.status).toBe("active");
  });

  test("invalidates an undersized restored snapshot and falls back to a fresh compatible sandbox", async () => {
    const store = memoryRepoSnapshotStore();
    const now = new Date();
    await store.insert({
      id: "snap-small-1",
      orgId: "org",
      repo: "acme/widget",
      branch: "main",
      providerKind: "daytona",
      fingerprint: "fp-small-1",
      providerSnapshotId: "snap-prov-small-1",
      setupDurationMs: 1000,
      createdAt: now,
      expiresAt: new Date(now.getTime() + 86_400_000),
    });
    const deletedSandboxes: string[] = [];
    const deletedSnapshots: string[] = [];
    const createdFrom: Array<string | undefined> = [];
    const provider = {
      capabilities: { snapshots: true },
      create: async (opts?: { snapshotId?: string; snapshot?: string }) => {
        createdFrom.push(opts?.snapshotId ?? opts?.snapshot);
        if (opts?.snapshotId === "snap-prov-small-1") {
          return {
            id: "sbx-undersized",
            state: "started",
            cpu: 1,
            memory: 2,
            delete: async () => { deletedSandboxes.push("sbx-undersized"); },
          } as unknown as SandboxHandle;
        }
        return {
          id: "sbx-fresh-big",
          state: "started",
          cpu: 4,
          memory: 16,
          delete: async () => { deletedSandboxes.push("sbx-fresh-big"); },
        } as unknown as SandboxHandle;
      },
      createSnapshot: async (_sourceId: string, name: string) => ({ id: name, name, state: "active" as const }),
      deleteSnapshot: async (id: string) => { deletedSnapshots.push(id); },
    } as unknown as SandboxBinding["provider"];
    const binding = {
      kind: "daytona",
      credential: "env",
      snapshot: "base-snap",
      userId: null,
      logins: [],
      provider,
    } as unknown as SandboxBinding;

    const lease = await acquireThreadSandbox(
      {
        runId: "run-grow",
        threadId: null,
        orgId: "org",
        repos: ["acme/widget:main"],
        emit: async () => undefined,
      } as unknown as EngineRunContext,
      { snapshot: "base-snap", chip: "runtime:codex", warmPool: false },
      {
        retained: async () => null,
        bindingForThread: async () => binding,
        bindingForRun: async () => binding,
        persist: async () => {},
        repoSnapshotStore: store,
      },
    );

    expect(lease.sandbox.id).toBe("sbx-fresh-big");
    expect(lease.repoSnapshot?.record).toBeNull();
    expect(lease.repoSnapshot?.restorationFailure).toContain("Sandbox resources are below the required target");
    expect(deletedSandboxes).toEqual(["sbx-undersized"]);
    expect(deletedSnapshots).toEqual(["snap-prov-small-1"]);
    expect(store.records.get("snap-small-1")?.status).toBe("invalidated");
    expect(store.records.get("snap-small-1")?.invalidationReason).toBe("resources_incompatible");
    expect(createdFrom).toEqual(["snap-prov-small-1", "base-snap"]);
  });

  test("records a named warm-pool claim as reuse", () => {
    const source = readFileSync(new URL("./thread-sandbox.ts", import.meta.url), "utf8");
    expect(source).toContain("claimCubeWarmSandbox(options.warmPool || undefined)");
    expect(source).toContain("reused = sandbox !== null");
  });

  test("records standardized sandbox acquisition timing outcomes", () => {
    const source = readFileSync(new URL("./thread-sandbox.ts", import.meta.url), "utf8");
    expect(source).toContain("RUN_TIMING_STAGES.sandboxRetained");
    expect(source).toContain("RUN_TIMING_STAGES.sandboxWarmPool");
    expect(source).toContain("RUN_TIMING_STAGES.sandboxCreate");
    expect(source).toContain("RUN_TIMING_OUTCOMES.hit");
    expect(source).toContain("RUN_TIMING_OUTCOMES.miss");
    expect(source).toContain("RUN_TIMING_OUTCOMES.success");
    expect(source).toContain("RUN_TIMING_OUTCOMES.failure");
  });
});
