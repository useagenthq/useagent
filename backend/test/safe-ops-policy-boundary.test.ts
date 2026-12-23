import { expect, spyOn, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import { db } from "../src/db/client";
import { providerEvents, reconcileQueue, runs } from "../src/db/schema";
import { createTurnProjector } from "../src/engines/turn-projector";
import type { EngineRunContext, HarnessInterimEvent } from "../src/engines/types";
import { runtimeThreadView } from "../src/engines/runtime-v2-view";
import { v2Item, v2PendingCommandApproval, v2Projection, v2Run, v2Snapshot } from "../src/engines/runtime-v2.test-support";
import { drainProviderEvents } from "../src/runs/provider-events";
import { createSecretRedactor } from "../src/secrets/redact";
import { acceptRunCancel, hasRunCancelIntent } from "../src/commands/cancel";
import { sqlStateOf } from "../src/db/pg-errors";
import { runTakesAutomaticAnswer } from "../src/runs/automatic-answer-fence";
import { canAnswerRecoveredApproval } from "../src/runs/recovered-approval-ownership";
import { claimDueReconciles, deleteReconcile, enqueueReconcile } from "../src/runs/reconcile-queue";
import { runDueReconciles } from "../src/runs/recovery";
import { stopRun } from "../src/runs/stop";
import { providerSessionBinding } from "@useagent/agent-harness/canonical";
import { providerProtocolIdentity } from "@useagent/agent-harness/control";
import { t3ProviderDrivers } from "../src/engines/t3-provider-driver";
import {
  approvalEventId,
  automaticAnswerTransaction,
  type AutomaticAnswerFence,
  replyToRuntimeApproval,
  type RuntimeApprovalReplyDependencies,
} from "../src/engines/runtime-approval";
import { SANDBOX_NAME_PREFIX } from "../src/sandboxes/sandbox-names";
import { dispatchRuntimeCommand } from "../src/engines/runtime-dispatch";

function approvalSnapshot(runId: string) {
  const threadId = `useagent-thread-${runId}`;
  const view = runtimeThreadView(v2Snapshot(1, v2Projection({
    thread: { id: threadId, runtimeMode: "approval-required", activeProviderThreadId: null },
    runs: [v2Run({ id: runId, status: "running", completedAt: null, threadId })],
    turnItems: [v2Item({
      id: "approval-item", type: "approval_request", runId, threadId, status: "waiting",
      requestId: "approval-1", requestKind: "command", prompt: "ls -la",
    })],
    runtimeRequests: [{ id: "approval-1", kind: "command", status: "pending" }],
    providerSessions: [],
    providerThreads: [],
  }, threadId)));
  return {
    snapshotSequence: 1,
    thread: {
      id: view.thread.id,
      latestTurn: { turnId: runId, state: "running" as const, assistantMessageId: null },
      messages: [],
      activities: view.thread.activities,
      session: null,
    },
  };
}

async function projectedPayload(answerSent: boolean): Promise<Record<string, unknown>> {
  const runId = `safe-policy-${crypto.randomUUID()}`;
  await db.insert(runs).values({
    id: runId, orgId: `org-${runId}`, userId: "user-1", prompt: "status", model: "model-1",
    engine: "opencode", status: "running", threadId: runId, permissionMode: "safe-operations",
  });
  const ctx = {
    runId,
    threadId: runId,
    signal: new AbortController().signal,
    emit: async () => undefined,
  } as unknown as EngineRunContext;
  const projector = createTurnProjector({
    ctx, redact: createSecretRedactor([]), engine: "opencode", seen: new Map(),
  });
  await projector.apply(approvalSnapshot(runId), () => ({
    policyAnswered: true,
    afterRecord: async () => answerSent,
  }));
  await drainProviderEvents(runId);
  const [row] = await db.select({ payload: providerEvents.payload }).from(providerEvents)
    .where(eq(providerEvents.runId, runId));
  return JSON.parse(row!.payload!);
}

test("the real turn projector marks an approval only after the policy answer is sent", async () => {
  const { sessionID, ...payload } = await projectedPayload(true);
  expect(typeof sessionID).toBe("string");
  expect(payload).toEqual({
    id: "approval-1",
    requestKind: "command",
    detail: "ls -la",
    answered_by: "safe-operations",
  });
});

test("the real turn projector restores an unmarked approval when the policy answer is not sent", async () => {
  const { sessionID, ...payload } = await projectedPayload(false);
  expect(typeof sessionID).toBe("string");
  expect(payload).toEqual({
    id: "approval-1",
    requestKind: "command",
    detail: "ls -la",
  });
});

async function claimedRecovery() {
  const runId = `safe-recovery-${crypto.randomUUID()}`;
  const orgId = `org-${runId}`;
  await db.insert(runs).values({
    id: runId, orgId, userId: "user-1", prompt: "status", model: "model-1",
    engine: "opencode", status: "running", threadId: runId, permissionMode: "safe-operations",
  });
  await enqueueReconcile({
    runId, threadId: runId, sandboxId: "sandbox-1", sessionId: "session-1",
    sinceAt: new Date(0), nextAttemptAt: new Date(0),
    deadline: new Date(Date.now() + 60_000),
  });
  // The queue is shared with other test files, so claim every due row and keep this run's.
  const claim = (await claimDueReconciles(100)).find((entry) => entry.runId === runId);
  if (!claim) throw new Error("expected this run's reconcile claim");
  return { runId, orgId, claim };
}

test("a real Stop intent fences the recovered approval immediately before reply", async () => {
  const { runId, orgId, claim } = await claimedRecovery();
  await acceptRunCancel({ orgId, actorId: null, runId });
  const deadline = new AbortController();

  expect(await canAnswerRecoveredApproval({ orgId, runId, leaseUntil: claim.leaseUntil }, deadline)).toBe(false);
  expect(deadline.signal.aborted).toBe(true);
});

test("a lost real reconcile claim fences the recovered approval immediately before reply", async () => {
  const { runId, orgId, claim } = await claimedRecovery();
  expect(await deleteReconcile(runId, claim.leaseUntil)).toBe(true);
  const deadline = new AbortController();

  expect(await canAnswerRecoveredApproval({ orgId, runId, leaseUntil: claim.leaseUntil }, deadline)).toBe(false);
  expect(deadline.signal.aborted).toBe(true);
});

test("a Stop committed before its signal reaches the turn refuses a live automatic answer", async () => {
  const runId = `safe-live-${crypto.randomUUID()}`;
  const orgId = `org-${runId}`;
  await db.insert(runs).values({
    id: runId, orgId, userId: "user-1", prompt: "status", model: "model-1",
    engine: "opencode", status: "running", threadId: runId, permissionMode: "safe-operations",
  });
  expect(await runTakesAutomaticAnswer(orgId, runId)).toBe(true);
  await acceptRunCancel({ orgId, actorId: null, runId });

  // A running run keeps its status until the turn hears the signal; the intent is what is durable.
  const [run] = await db.select({ status: runs.status }).from(runs).where(eq(runs.id, runId));
  expect(run?.status).toBe("running");
  expect(await runTakesAutomaticAnswer(orgId, runId)).toBe(false);
});

/** Whether some backend waits on a lock that `pid` holds, polled until it does or `settled` says to give up. */
async function lockBlockedBy(pid: number, settled: () => boolean): Promise<boolean> {
  while (!settled()) {
    const [row] = await db.execute(sql`
      select count(*)::int as blocked from pg_stat_activity
      where ${pid}::int = any(pg_blocking_pids(pid))`) as unknown as Array<{ blocked: number }>;
    if ((row?.blocked ?? 0) > 0) return true;
    await Bun.sleep(5);
  }
  return false;
}

/** One automatic reply on a one-shot socket whose `call` is `write`, with a ledger kept in memory. */
function replyOnSocket(input: {
  readonly runId: string;
  readonly canReply: AutomaticAnswerFence;
  readonly signal: AbortSignal;
  readonly write: (payload: unknown) => Promise<unknown>;
}) {
  const ledger = new Set<string>();
  const outcome = replyToRuntimeApproval({
    runId: input.runId, threadId: input.runId, sessionId: `${SANDBOX_NAME_PREFIX}-thread-thread-1`,
    requestId: "approval-1", decision: "accept", signal: input.signal, expectedSandbox: null,
    permissionMode: "safe-operations", canReply: input.canReply,
  }, {
    eventExists: async (id) => ledger.has(id),
    resolveSandbox: async () => ({ id: `sandbox-${input.runId}` } as never),
    request: (async () => v2PendingCommandApproval("approval-1", "ls -la")) as unknown as RuntimeApprovalReplyDependencies["request"],
    dispatch: (sandbox, command, signal, options) => dispatchRuntimeCommand(sandbox, command, signal, {
      ...options,
      open: (async () => ({
        call: async (_tag: string, payload: unknown) => input.write(payload),
        stream: async () => {},
        close: () => {},
      })) as never,
    }),
    recordEvent: (async (event: { readonly id: string }) => { ledger.add(event.id); }) as unknown as RuntimeApprovalReplyDependencies["recordEvent"],
  }).then(() => "sent" as const, (error: unknown) => error);
  return { outcome, ledger };
}

test.each(["live", "recovered"] as const)("a Stop that arrives after the %s fence passes waits until the accept is out", async (path) => {
  const { runId, orgId, claim } = await claimedRecovery();
  const fence: AutomaticAnswerFence = path === "live"
    ? (exec) => runTakesAutomaticAnswer(orgId, runId, exec)
    : (exec) => canAnswerRecoveredApproval({ orgId, runId, leaseUntil: claim.leaseUntil }, new AbortController(), exec);
  const sent: unknown[] = [];
  let stop: Promise<unknown> = Promise.resolve();
  let stopSettled = false;
  let stopSettledAtSend: boolean | null = null;
  let stopWaitedOnFence = false;

  const { outcome } = replyOnSocket({
    runId, signal: new AbortController().signal,
    canReply: async (exec = db) => {
      const owned = await fence(exec);
      // Stop starts once the fence has read the run: it must wait for the answer's transaction.
      const [backend] = await exec.execute(sql`select pg_backend_pid() as pid`) as unknown as Array<{ pid: number }>;
      stop = stopRun({ orgId, actorId: null, runId }).finally(() => { stopSettled = true; });
      stopWaitedOnFence = await lockBlockedBy(backend!.pid, () => stopSettled);
      return owned;
    },
    write: async (payload) => {
      stopSettledAtSend = stopSettled;
      sent.push(payload);
      return { sequence: 2 };
    },
  });

  expect(await outcome).toBe("sent");
  expect(stopWaitedOnFence).toBe(true);
  expect(stopSettledAtSend).toBe(false);
  expect(sent).toEqual([expect.objectContaining({ requestId: "approval-1", decision: "accept" })]);
  expect(await stop).toMatchObject({ status: "cancelling" });
});

test("a runtime that never answers holds no lock after the write: Stop goes through while the answer waits", async () => {
  const { runId, orgId } = await claimedRecovery();
  const controller = new AbortController();
  const wrote = Promise.withResolvers<void>();
  const { outcome } = replyOnSocket({
    runId, signal: controller.signal,
    canReply: (exec) => runTakesAutomaticAnswer(orgId, runId, exec),
    write: () => {
      wrote.resolve();
      return new Promise(() => {});
    },
  });
  await wrote.promise;

  const stop = await Promise.race([
    stopRun({ orgId, actorId: null, runId }),
    Bun.sleep(5_000).then(() => "Stop is still waiting on the answer"),
  ]);
  expect(stop).toMatchObject({ status: "cancelling" });
  controller.abort(new Error("test over"));
  expect(await outcome).toBeInstanceOf(Error);
});

async function parkedPolicyRun() {
  const runId = `safe-failed-reply-${crypto.randomUUID()}`;
  const sessionId = "session-1";
  const sandboxId = "sandbox-1";
  const driver = t3ProviderDrivers.opencode;
  await db.insert(runs).values({
    id: runId, orgId: `org-${runId}`, userId: "user-1", prompt: "status", model: "model-1",
    engine: "opencode", status: "running", threadId: runId, permissionMode: "safe-operations", sandboxId,
    engineSessionId: sessionId,
    providerSession: providerSessionBinding({
      provider: "opencode", nativeSessionId: sessionId,
      protocolVersion: providerProtocolIdentity(driver.descriptor.protocol),
      runtime: { kind: "sandbox", id: sandboxId }, capabilities: {} as never,
      generation: driver.descriptor.sessionGeneration as number,
    }),
  });
  const event: HarnessInterimEvent = {
    id: approvalEventId(runId, "approval-1", "requested"), runScopedId: true,
    provider: "t3", eventType: "approval.requested", sessionId,
    payload: { id: "approval-1", sessionID: sessionId, requestKind: "command", detail: "ls -la" },
  };
  await enqueueReconcile({
    runId, threadId: runId, sandboxId, sessionId, sinceAt: new Date(0),
    nextAttemptAt: new Date(Date.now() - 1_000), deadline: new Date(Date.now() + 60_000),
  });
  return { runId, event };
}

test.each(["reads the runtime", "opens its socket"] as const)("a real Stop that lands while the recovered reply %s sends no accept", async (moment) => {
  const { runId, event } = await parkedPolicyRun();
  const sent: unknown[] = [];
  const stops: unknown[] = [];
  const stop = async () => { stops.push(await stopRun({ orgId: `org-${runId}`, actorId: null, runId })); };
  const logged = spyOn(console, "error").mockImplementation(() => {});
  try {
    await runDueReconciles(async () => ({ status: "in_progress", events: [event] }), async () => {}, {
      eventExists: async () => false,
      resolveSandbox: async () => ({ id: `sandbox-${runId}` } as never),
      request: (async () => {
        if (moment === "reads the runtime") await stop();
        return v2PendingCommandApproval("approval-1", "ls -la");
      }) as unknown as RuntimeApprovalReplyDependencies["request"],
      // The real dispatch, on a one-shot socket whose open is faked.
      dispatch: (sandbox, command, signal, options) => dispatchRuntimeCommand(sandbox, command, signal, {
        ...options,
        open: (async () => {
          if (moment === "opens its socket") await stop();
          return {
            call: async (_tag: string, payload: unknown) => { sent.push(payload); return { sequence: 2 }; },
            stream: async () => {},
            close: () => {},
          };
        }) as never,
      }),
    });
  } finally {
    logged.mockRestore();
  }

  expect(stops).toEqual([{ status: "cancelling", replay: false, children: 0 }]);
  expect(sent).toEqual([]);
  expect(await db.select().from(providerEvents)
    .where(eq(providerEvents.id, approvalEventId(runId, "approval-1", "responded")))).toEqual([]);
  const [run] = await db.select({ status: runs.status }).from(runs).where(eq(runs.id, runId));
  expect(run?.status).toBe("failed");
});

test("a recovered answer whose fence waits past its bound rolls back unsent, leaves the request pending and lets Stop through", async () => {
  const { runId, event } = await parkedPolicyRun();
  const orgId = `org-${runId}`;
  const sent: unknown[] = [];
  const release = Promise.withResolvers<void>();
  const holding = Promise.withResolvers<number>();
  const fencePid = Promise.withResolvers<number>();
  let holder: Promise<void> = Promise.resolve();
  let answerSettled = false;
  const bounded = automaticAnswerTransaction(2_000);
  const logged = spyOn(console, "error").mockImplementation(() => {});
  let failures: unknown[][] = [];
  try {
    const tick = runDueReconciles(async () => ({ status: "in_progress", events: [event] }), async () => {}, {
      eventExists: async () => false,
      // The queue is shared with other test files: only this run's reply reaches a runtime.
      resolveSandbox: async (threadId) => {
        if (threadId !== runId) throw new Error("another test's run");
        return { id: `sandbox-${runId}` } as never;
      },
      request: (async () => {
        // The tick holds its claim; another writer now locks the claim row, so the fence waits on it.
        holder = db.transaction(async (tx) => {
          await tx.select({ runId: reconcileQueue.runId }).from(reconcileQueue)
            .where(eq(reconcileQueue.runId, runId)).for("update");
          const [backend] = await tx.execute(sql`select pg_backend_pid() as pid`) as unknown as Array<{ pid: number }>;
          holding.resolve(backend!.pid);
          await release.promise;
        });
        await holding.promise;
        return v2PendingCommandApproval("approval-1", "ls -la");
      }) as unknown as RuntimeApprovalReplyDependencies["request"],
      dispatch: (sandbox, command, signal, options) => dispatchRuntimeCommand(sandbox, command, signal, {
        ...options,
        open: (async () => ({
          call: async (_tag: string, payload: unknown) => { sent.push(payload); return { sequence: 2 }; },
          stream: async () => {},
          close: () => {},
        })) as never,
      }),
      transaction: (work) => bounded(async (tx) => {
        const [backend] = await tx.execute(sql`select pg_backend_pid() as pid`) as unknown as Array<{ pid: number }>;
        fencePid.resolve(backend!.pid);
        return work(tx);
      }).finally(() => { answerSettled = true; }),
    });

    expect(await lockBlockedBy(await holding.promise, () => answerSettled)).toBe(true);
    const stop = stopRun({ orgId, actorId: null, runId });
    expect(await lockBlockedBy(await fencePid.promise, () => answerSettled)).toBe(true);
    // The bound ends the fence's wait: Stop records its intent while the claim row is still held.
    while (!(await hasRunCancelIntent(orgId, runId))) await Bun.sleep(5);
    release.resolve();
    await holder;
    await tick;
    expect(await stop).toMatchObject({ status: "cancelling" });
    failures = logged.mock.calls.filter(([message]) => String(message).includes(`permission policy answer for approval-1 on run ${runId}`));
  } finally {
    release.resolve();
    logged.mockRestore();
  }

  expect(sent).toEqual([]);
  // 57014: the statement timeout cancelled the fence's wait for the claim row.
  expect(failures.map(([, error]) => sqlStateOf(error))).toEqual(["57014"]);
  // The stored request stays unmarked, so it shows as pending to a member.
  const stored = await db.select().from(providerEvents).where(eq(providerEvents.runId, runId));
  const requested = stored.find((row) => row.id === event.id);
  expect(JSON.parse(requested!.payload!)).toEqual({
    id: "approval-1", sessionID: "session-1", requestKind: "command", detail: "ls -la",
  });
  expect(stored.some((row) => row.id === approvalEventId(runId, "approval-1", "responded"))).toBe(false);
});

test("a failed recovered reply leaves the stored request unmarked and pending through the real reconcile entry point", async () => {
  const { runId, event } = await parkedPolicyRun();
  await runDueReconciles(async () => ({ status: "in_progress", events: [event] }), async () => {}, {
    eventExists: async () => false,
    resolveSandbox: async () => { throw new Error("runtime unavailable"); },
  });

  const [stored] = await db.select().from(providerEvents).where(eq(providerEvents.runId, runId));
  const payload = JSON.parse(stored!.payload!);
  expect(payload).toEqual({
    id: "approval-1", sessionID: "session-1", requestKind: "command", detail: "ls -la",
  });
});

test("an unrecordable event cannot leave a later failed recovered reply marked", async () => {
  const { runId, event: first } = await parkedPolicyRun();
  const second: HarnessInterimEvent = {
    ...first,
    id: approvalEventId(runId, "approval-2", "requested"),
    payload: { ...first.payload as Record<string, unknown>, id: "approval-2" },
  };
  const unrecordable: HarnessInterimEvent = {
    ...first,
    id: "wrong-run-scoped-id",
    eventType: "approval.resolved",
    payload: { requestId: "not-an-approval" },
  };
  let replies = 0;
  const threadId = "session-1";
  const pending = v2Snapshot(1, v2Projection({
    thread: { id: threadId, runtimeMode: "approval-required", activeProviderThreadId: null },
    runs: [v2Run({ id: runId, status: "running", completedAt: null, threadId })],
    turnItems: ["approval-1", "approval-2"].map((requestId, ordinal) => v2Item({
      id: `item-${requestId}`, type: "approval_request", runId, threadId, status: "waiting",
      requestId, requestKind: "command", prompt: "ls -la", ordinal,
    })),
    runtimeRequests: ["approval-1", "approval-2"].map((id) => ({ id, kind: "command", status: "pending" })),
    providerSessions: [],
    providerThreads: [],
  }, threadId));

  await runDueReconciles(
    async () => ({ status: "in_progress", events: [unrecordable, first, second] }),
    async () => {},
    {
      resolveSandbox: async () => ({} as never),
      request: (async () => pending) as never,
      dispatch: async () => {
        if (++replies === 2) throw new Error("second reply failed");
        return { sequence: 2 };
      },
    },
  );

  const stored = await db.select().from(providerEvents).where(eq(providerEvents.runId, runId));
  const secondPayload = stored.map((row) => JSON.parse(row.payload!))
    .find((payload) => payload.id === "approval-2");
  expect(replies).toBe(2);
  expect(secondPayload).toEqual({
    id: "approval-2", sessionID: "session-1", requestKind: "command", detail: "ls -la",
  });
});

test("a tick that lost its claim cannot overwrite its replacement tick's approval marker", async () => {
  const { runId, event } = await parkedPolicyRun();
  let releaseReply!: () => void;
  let replyStarted!: () => void;
  const released = new Promise<void>((resolve) => { releaseReply = resolve; });
  const started = new Promise<void>((resolve) => { replyStarted = resolve; });
  const staleTick = runDueReconciles(async () => ({ status: "in_progress", events: [event] }), async () => {}, {
    eventExists: async () => false,
    resolveSandbox: async () => { replyStarted(); await released; throw new Error("stale reply failed"); },
  });
  await started;
  await db.update(reconcileQueue).set({ nextAttemptAt: new Date(Date.now() - 1_000) })
    .where(eq(reconcileQueue.runId, runId));
  await runDueReconciles(async () => ({ status: "in_progress", events: [event] }), async () => {}, {
    eventExists: async () => true,
  });
  releaseReply();
  expect((await staleTick).lost).toBe(1);

  // The replacement tick also records its reprobe, so name the row this test is about.
  const [stored] = await db.select().from(providerEvents)
    .where(and(eq(providerEvents.runId, runId), eq(providerEvents.eventType, "approval.requested")));
  expect(JSON.parse(stored!.payload!)).toEqual({
    id: "approval-1", sessionID: "session-1", requestKind: "command", detail: "ls -la",
    answered_by: "safe-operations",
  });
});
