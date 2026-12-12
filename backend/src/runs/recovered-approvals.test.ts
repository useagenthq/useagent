import { describe, expect, test } from "bun:test";
import type { HarnessInterimEvent } from "../engines/types";
import { answerRecoveredApprovals, markPolicyAnsweredApprovals, recoverablePolicyApprovalIds } from "./recovered-approvals";

const approval: HarnessInterimEvent = {
  id: "event-1",
  provider: "t3",
  eventType: "approval.requested",
  payload: { id: "approval-1", requestKind: "command", detail: "git status" },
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
      detail: "git status",
      answered_by: "safe-operations",
    });
    expect(JSON.stringify(marked)).toContain("git status");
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
});
