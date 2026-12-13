import { describe, expect, test } from "bun:test";
import {
  assertRuntimeApprovalPending,
  replyToRuntimeApproval,
  resolveRuntimeApprovalSandbox,
  RuntimeApprovalError,
  type RuntimeApprovalReplyDependencies,
  validateRuntimeApprovalDecision,
} from "./runtime-approval";
import type { RuntimeThreadSnapshot } from "./runtime-orchestration";
import { v2PendingCommandApproval } from "./runtime-v2.test-support";
import { SANDBOX_NAME_PREFIX } from "../sandboxes/sandbox-names";

function snapshot(resolved = false): RuntimeThreadSnapshot {
  return {
    snapshotSequence: resolved ? 3 : 2,
    thread: {
      id: `${SANDBOX_NAME_PREFIX}-thread-thread-1`,
      latestTurn: { turnId: "turn-1", state: "running", assistantMessageId: null },
      messages: [],
      activities: [
        {
          id: "activity-approval",
          tone: "approval",
          kind: "approval.requested",
          summary: "Command approval requested",
          payload: { requestId: "approval-1", requestKind: "command", detail: "git status" },
          turnId: "turn-1",
        },
        ...(resolved
          ? [{
              id: "activity-resolved",
              tone: "approval" as const,
              kind: "approval.resolved",
              summary: "Approval resolved",
              payload: { requestId: "approval-1", decision: "accept" },
              turnId: "turn-1",
            }]
          : []),
      ],
      session: { status: "running", lastError: null },
    },
  };
}

describe("T3 native approvals", () => {
  test("strictly resolves a constrained run without consulting the preview cache", async () => {
    const expectedSandbox = {
      version: 1 as const,
      sandboxId: "sandbox-1",
      provider: "cube" as const,
      credential: "env" as const,
      ownerOrgId: "org-1",
      ownerUserId: null,
      credentialGeneration: "a".repeat(64),
    };
    let expectedCalls = 0;
    let previewCalls = 0;
    const dependencies = {
      expected: async (expected, threadId) => {
        expectedCalls += 1;
        expect(expected).toEqual(expectedSandbox);
        expect(threadId).toBe("thread-1");
        return {} as never;
      },
      preview: async () => {
        previewCalls += 1;
        return {} as never;
      },
    } satisfies Parameters<typeof resolveRuntimeApprovalSandbox>[2];
    await resolveRuntimeApprovalSandbox("thread-1", expectedSandbox, dependencies);
    expect(expectedCalls).toBe(1);
    expect(previewCalls).toBe(0);
    await resolveRuntimeApprovalSandbox("thread-1", null, dependencies);
    expect(expectedCalls).toBe(1);
    expect(previewCalls).toBe(1);
  });

  test("accepts only T3's native decisions", () => {
    expect(validateRuntimeApprovalDecision("acceptForSession")).toBe("acceptForSession");
    expect(() => validateRuntimeApprovalDecision("always")).toThrow(RuntimeApprovalError);
  });

  test("refuses a Safe operations session grant before contacting the runtime", async () => {
    let resolved = false;
    await expect(replyToRuntimeApproval({
      runId: "run-1",
      threadId: "thread-1",
      sessionId: "session-1",
      requestId: "approval-1",
      decision: "acceptForSession",
      signal: new AbortController().signal,
      expectedSandbox: null,
      permissionMode: "safe-operations",
    }, {
      eventExists: async () => false,
      resolveSandbox: async () => {
        resolved = true;
        return {} as never;
      },
    })).rejects.toMatchObject({ code: "approval_session_grant_forbidden", status: 403 });
    expect(resolved).toBe(false);
  });

  describe("an automatic answer's fence before the dispatch", () => {
    const threadId = `${SANDBOX_NAME_PREFIX}-thread-thread-1`;
    const pendingThread = v2PendingCommandApproval("approval-1", "ls -la");

    /** Replies once; `duringRead` runs while the reply reads the runtime thread. */
    async function replyWhile(duringRead: () => void, canReply: () => boolean, signal: AbortSignal) {
      const dispatched: unknown[] = [];
      const ledger = new Set<string>();
      const outcome = await replyToRuntimeApproval({
        runId: "run-1",
        threadId: "thread-1",
        sessionId: threadId,
        requestId: "approval-1",
        decision: "accept",
        signal,
        expectedSandbox: null,
        permissionMode: "safe-operations",
        canReply,
      }, {
        eventExists: async (id) => ledger.has(id),
        resolveSandbox: async () => ({} as never),
        request: (async () => { duringRead(); return pendingThread; }) as unknown as RuntimeApprovalReplyDependencies["request"],
        dispatch: async (_sandbox, command) => { dispatched.push(command); return { sequence: 3 }; },
        recordEvent: (async (event: { readonly id: string }) => { ledger.add(event.id); }) as unknown as RuntimeApprovalReplyDependencies["recordEvent"],
      }).then(() => "sent", (error: unknown) => error);
      return { outcome, dispatched };
    }

    test("sends an answer whose run still owns it", async () => {
      const { outcome, dispatched } = await replyWhile(() => {}, () => true, new AbortController().signal);
      expect(outcome).toBe("sent");
      expect(dispatched).toEqual([expect.objectContaining({ requestId: "approval-1", decision: "accept" })]);
    });

    test("drops an answer whose run settled or changed owner during the read", async () => {
      let owned = true;
      const { outcome, dispatched } = await replyWhile(() => { owned = false; }, () => owned, new AbortController().signal);
      expect(outcome).toMatchObject({ code: "approval_reply_fenced", status: 409 });
      expect(dispatched).toEqual([]);
    });

    test("drops an answer whose run was stopped during the read", async () => {
      const controller = new AbortController();
      const stop = new Error("Stopped by user");
      const { outcome, dispatched } = await replyWhile(() => controller.abort(stop), () => true, controller.signal);
      expect(outcome).toBe(stop);
      expect(dispatched).toEqual([]);
    });
  });

  test("returns the pending request and fails closed once resolved", () => {
    expect(assertRuntimeApprovalPending(
      snapshot(),
      `${SANDBOX_NAME_PREFIX}-thread-thread-1`,
      "approval-1",
    )).toMatchObject({ id: "approval-1", requestKind: "command" });
    expect(() => assertRuntimeApprovalPending(
      snapshot(true),
      `${SANDBOX_NAME_PREFIX}-thread-thread-1`,
      "approval-1",
    )).toThrow(RuntimeApprovalError);
  });

  test("keeps provider-generic approvals actionable without misclassifying them", () => {
    const base = snapshot();
    const generic: RuntimeThreadSnapshot = {
      ...base,
      thread: {
        ...base.thread,
        activities: [{
          ...base.thread.activities[0]!,
          payload: { requestId: "approval-1", requestType: "unknown", detail: "*" },
        }],
      },
    };
    expect(assertRuntimeApprovalPending(
      generic,
      `${SANDBOX_NAME_PREFIX}-thread-thread-1`,
      "approval-1",
    )).toMatchObject({ id: "approval-1", requestKind: "other" });
  });
});
