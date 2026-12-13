import { describe, expect, test } from "bun:test";
import {
  assertRuntimeApprovalPending,
  replyToRuntimeApproval,
  resolveRuntimeApprovalSandbox,
  RuntimeApprovalError,
  type RuntimeApprovalReplyDependencies,
  validateRuntimeApprovalDecision,
} from "./runtime-approval";
import { dispatchRuntimeCommand } from "./runtime-dispatch";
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

  describe("an automatic answer's fence at the send", () => {
    const threadId = `${SANDBOX_NAME_PREFIX}-thread-thread-1`;
    const pendingThread = v2PendingCommandApproval("approval-1", "ls -la");
    type Moment = "read" | "open";

    /** Replies once through the real dispatch on a one-shot socket; `act` runs at
     *  `moment`: while the reply reads the runtime thread, or while dispatch opens
     *  the socket. */
    async function replyWhile(moment: Moment, act: () => void, canReply: () => boolean, signal: AbortSignal) {
      const sent: unknown[] = [];
      const socket = {
        closed: 0,
        call: async (_tag: string, payload: unknown) => { sent.push(payload); return { sequence: 3 }; },
        stream: async () => {},
        close: () => { socket.closed += 1; },
      };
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
        resolveSandbox: async () => ({ id: "sandbox-fence" } as never),
        request: (async () => {
          if (moment === "read") act();
          return pendingThread;
        }) as unknown as RuntimeApprovalReplyDependencies["request"],
        dispatch: (sandbox, command, dispatchSignal, options) => dispatchRuntimeCommand(sandbox, command, dispatchSignal, {
          ...options,
          open: (async () => {
            if (moment === "open") act();
            return socket;
          }) as never,
        }),
        recordEvent: (async (event: { readonly id: string }) => { ledger.add(event.id); }) as unknown as RuntimeApprovalReplyDependencies["recordEvent"],
      }).then(() => "sent", (error: unknown) => error);
      return { outcome, sent, closed: socket.closed };
    }

    test("sends an answer whose run still owns it", async () => {
      const { outcome, sent, closed } = await replyWhile("read", () => {}, () => true, new AbortController().signal);
      expect(outcome).toBe("sent");
      expect(sent).toEqual([expect.objectContaining({ requestId: "approval-1", decision: "accept" })]);
      expect(closed).toBe(1);
    });

    test.each<Moment>(["read", "open"])("drops an answer whose run settled or changed owner during the %s", async (moment) => {
      let owned = true;
      const { outcome, sent, closed } = await replyWhile(moment, () => { owned = false; }, () => owned, new AbortController().signal);
      expect(outcome).toMatchObject({ code: "approval_reply_fenced", status: 409 });
      expect(sent).toEqual([]);
      expect(closed).toBe(1);
    });

    test.each<Moment>(["read", "open"])("drops an answer whose run was stopped during the %s", async (moment) => {
      const controller = new AbortController();
      const stop = new Error("Stopped by user");
      const { outcome, sent } = await replyWhile(moment, () => controller.abort(stop), () => true, controller.signal);
      expect(outcome).toBe(stop);
      expect(sent).toEqual([]);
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
