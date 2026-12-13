import { expect, spyOn, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { db } from "../src/db/client";
import { providerEvents, reconcileQueue, runs } from "../src/db/schema";
import { createTurnProjector } from "../src/engines/turn-projector";
import type { EngineRunContext, HarnessInterimEvent } from "../src/engines/types";
import { runtimeThreadView } from "../src/engines/runtime-v2-view";
import { v2Item, v2PendingCommandApproval, v2Projection, v2Run, v2Snapshot } from "../src/engines/runtime-v2.test-support";
import { drainProviderEvents } from "../src/runs/provider-events";
import { createSecretRedactor } from "../src/secrets/redact";
import { acceptRunCancel } from "../src/commands/cancel";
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

test.each(["live", "recovered"] as const)("a Stop that arrives after the %s fence passes waits until the accept is out", async (path) => {
  const { runId, orgId, claim } = await claimedRecovery();
  const fence: AutomaticAnswerFence = path === "live"
    ? (exec) => runTakesAutomaticAnswer(orgId, runId, exec)
    : (exec) => canAnswerRecoveredApproval({ orgId, runId, leaseUntil: claim.leaseUntil }, new AbortController(), exec);
  const sent: unknown[] = [];
  const ledger = new Set<string>();
  let stop: Promise<unknown> = Promise.resolve();
  let stopSettled = false;
  let stopSettledAtSend: boolean | null = null;
  let stopWaitedOnFence = false;

  await replyToRuntimeApproval({
    runId, threadId: runId, sessionId: `${SANDBOX_NAME_PREFIX}-thread-thread-1`, requestId: "approval-1",
    decision: "accept", signal: new AbortController().signal, expectedSandbox: null,
    permissionMode: "safe-operations",
    canReply: async (exec = db) => {
      const owned = await fence(exec);
      // Stop starts once the fence has read the run: it must wait for the answer's transaction.
      const [backend] = await exec.execute(sql`select pg_backend_pid() as pid`) as unknown as Array<{ pid: number }>;
      stop = stopRun({ orgId, actorId: null, runId }).finally(() => { stopSettled = true; });
      stopWaitedOnFence = await lockBlockedBy(backend!.pid, () => stopSettled);
      return owned;
    },
  }, {
    eventExists: async (id) => ledger.has(id),
    resolveSandbox: async () => ({ id: `sandbox-${runId}` } as never),
    request: (async () => v2PendingCommandApproval("approval-1", "ls -la")) as unknown as RuntimeApprovalReplyDependencies["request"],
    dispatch: (sandbox, command, signal, options) => dispatchRuntimeCommand(sandbox, command, signal, {
      ...options,
      open: (async () => ({
        call: async (_tag: string, payload: unknown) => {
          stopSettledAtSend = stopSettled;
          sent.push(payload);
          return { sequence: 2 };
        },
        stream: async () => {},
        close: () => {},
      })) as never,
    }),
    recordEvent: (async (event: { readonly id: string }) => { ledger.add(event.id); }) as unknown as RuntimeApprovalReplyDependencies["recordEvent"],
  });

  expect(stopWaitedOnFence).toBe(true);
  expect(stopSettledAtSend).toBe(false);
  expect(sent).toEqual([expect.objectContaining({ requestId: "approval-1", decision: "accept" })]);
  expect(await stop).toMatchObject({ status: "cancelling" });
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

  const [stored] = await db.select().from(providerEvents).where(eq(providerEvents.runId, runId));
  expect(JSON.parse(stored!.payload!)).toEqual({
    id: "approval-1", sessionID: "session-1", requestKind: "command", detail: "ls -la",
    answered_by: "safe-operations",
  });
});
