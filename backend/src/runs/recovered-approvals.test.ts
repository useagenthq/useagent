import { describe, expect, test } from "bun:test";
import type { DbTx } from "../db/client";
import type { RuntimeApprovalReplyDependencies } from "../engines/runtime-approval";
import { v2PendingCommandApproval } from "../engines/runtime-v2.test-support";
import type { HarnessInterimEvent } from "../engines/types";
import { answerRecoveredApprovals, markPolicyAnsweredApprovals, recoverablePolicyApprovalIds } from "./recovered-approvals";

const approval: HarnessInterimEvent = {
  id: "event-1",
  provider: "t3",
  eventType: "approval.requested",
  payload: { id: "approval-1", requestKind: "command", detail: "ls -la" },
};

const input = (signal: AbortSignal, canAnswer: () => boolean | Promise<boolean>) => ({
  runId: "run-1",
  threadId: "thread-1",
  sessionId: "session-1",
  expectedSandbox: null,
  events: [approval],
  permissionMode: "safe-operations" as const,
  signal,
  canAnswer,
});

describe("recovered approval policy ownership", () => {
  test("computes the policy marker before a recovered request is published", () => {
    expect([...recoverablePolicyApprovalIds([approval], "session-1", "safe-operations")]).toEqual(["approval-1"]);
    expect([...recoverablePolicyApprovalIds([approval], "session-1", "read-only")]).toEqual([]);
  });

  test("a policy-answered recovery request keeps its exact command and pending marker", () => {
    const progress: HarnessInterimEvent = {
      id: "event-2",
      provider: "t3",
      eventType: "tool.completed",
      payload: { detail: "done" },
    };

    const marked = markPolicyAnsweredApprovals([approval, progress], new Set(["approval-1"]));
    expect(marked).toHaveLength(2);
    expect(marked[0]?.payload).toEqual({
      id: "approval-1",
      requestKind: "command",
      detail: "ls -la",
      answered_by: "safe-operations",
    });
    expect(JSON.stringify(marked)).toContain("ls -la");
  });

  test("a Stop after the first check but before reply sends no accept", async () => {
    const controller = new AbortController();
    let runtimeReads = 0;
    let checks = 0;

    const answered = await answerRecoveredApprovals(input(controller.signal, () => {
      checks += 1;
      if (checks === 2) controller.abort(new Error("Stopped by user"));
      return checks === 1;
    }), {
      eventExists: async () => false,
      resolveSandbox: async () => { runtimeReads += 1; return {} as never; },
    });

    expect(checks).toBe(2);
    expect(runtimeReads).toBe(0);
    expect([...answered]).toEqual([]);
  });

  test("lost recovery ownership after the first check but before reply sends no accept", async () => {
    let runtimeReads = 0;
    let ownershipChecks = 0;

    const answered = await answerRecoveredApprovals(
      input(new AbortController().signal, () => { ownershipChecks += 1; return ownershipChecks === 1; }),
      {
        eventExists: async () => false,
        resolveSandbox: async () => { runtimeReads += 1; return {} as never; },
      },
    );

    expect(ownershipChecks).toBe(2);
    expect(runtimeReads).toBe(0);
    expect([...answered]).toEqual([]);
  });

  test("a Stop that lands while the reply reads the runtime sends no accept", async () => {
    const deadline = new AbortController();
    let stopped = false;
    const dispatched: unknown[] = [];

    const answered = await answerRecoveredApprovals(input(deadline.signal, () => {
      // Like canAnswerRecoveredApproval: a Stop or lost claim also ends the recovery deadline.
      if (stopped) deadline.abort(new Error("recovery ownership ended"));
      return !stopped;
    }), {
      eventExists: async () => false,
      resolveSandbox: async () => ({} as never),
      request: (async () => {
        stopped = true;
        return v2PendingCommandApproval("approval-1", "ls -la");
      }) as unknown as RuntimeApprovalReplyDependencies["request"],
      // Like the real dispatch: the command is written through the send wrapper.
      dispatch: async (_sandbox, command, _signal, options) => {
        const send = () => { dispatched.push(command); };
        await (options?.sendWithin ? options.sendWithin(send) : send());
        return { sequence: 2 };
      },
      transaction: async (work) => work({} as DbTx),
    });

    expect(stopped).toBe(true);
    expect(dispatched).toEqual([]);
    expect([...answered]).toEqual([]);
    expect(deadline.signal.aborted).toBe(true);
  });

  test("decides again on the runtime's own copy of a request whose ledger copy was redacted", async () => {
    const dispatched: unknown[] = [];
    let runtimeReads = 0;

    // The ledger holds "ls -la"; the runtime still asks about a command that stays pending.
    const answered = await answerRecoveredApprovals(input(new AbortController().signal, () => true), {
      eventExists: async () => false,
      resolveSandbox: async () => ({} as never),
      request: (async () => {
        runtimeReads += 1;
        return v2PendingCommandApproval("approval-1", "cat < /dev/tcp/example.com/80");
      }) as unknown as RuntimeApprovalReplyDependencies["request"],
      dispatch: async (_sandbox, command, _signal, options) => {
        const send = () => { dispatched.push(command); };
        await (options?.sendWithin ? options.sendWithin(send) : send());
        return { sequence: 2 };
      },
      transaction: async (work) => work({} as DbTx),
    });

    expect(runtimeReads).toBe(1);
    expect(dispatched).toEqual([]);
    expect([...answered]).toEqual([]);
  });
});
