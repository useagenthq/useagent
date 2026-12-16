import { describe, expect, test } from "bun:test";
import { selectPendingApproval, selectPendingApprovalOwner } from "./approval-state";
import type { NativeFrame } from "./native-events";

function frame(seq: number, eventType: string, payload: unknown): NativeFrame {
  return {
    schemaVersion: 1,
    eventId: `event-${seq}`,
    seq,
    provider: "t3",
    eventType,
    native: {
      sessionId: "runtime-thread-1",
      parentSessionId: null,
      messageId: null,
      partId: null,
      callId: null,
    },
    payload,
  };
}

describe("native approval state", () => {
  const requested = frame(1, "approval.requested", {
    id: "approval-1",
    sessionID: "runtime-thread-1",
    requestKind: "command",
    detail: "git status",
  });

  test("keeps an approval pending until a durable response or resolution", () => {
    expect(selectPendingApproval([requested])).toMatchObject({ id: "approval-1" });
    expect(
      selectPendingApproval([
        requested,
        frame(2, "approval.responded", { requestId: "approval-1", decision: "accept" }),
      ]),
    ).toBeNull();
  });

  test("a Safe operations-owned request stays in the run log but is not announced as pending", () => {
    const policyAnswered = frame(1, "approval.requested", {
      id: "approval-1",
      sessionID: "runtime-thread-1",
      requestKind: "command",
      detail: "git status",
      answered_by: "safe-operations",
    });

    expect(JSON.stringify(policyAnswered.payload)).toContain("git status");
    expect(selectPendingApproval([policyAnswered])).toBeNull();
  });

  test("ignores malformed or non-T3 approval frames", () => {
    const malformed = frame(2, "approval.requested", { id: "approval-2" });
    expect(selectPendingApproval([malformed])).toBeNull();
    expect(selectPendingApproval([{ ...requested, provider: "opencode" }])).toBeNull();
  });

  test("renders provider-generic approval requests as other", () => {
    expect(selectPendingApproval([
      frame(3, "approval.requested", {
        id: "approval-3",
        sessionID: "runtime-thread-1",
        requestType: "unknown",
        detail: "*",
      }),
    ])).toMatchObject({ id: "approval-3", requestKind: "other" });
  });

  test("a Guard owner keeps the session grant when a Safe operations follow-up is queued", () => {
    const owner = selectPendingApprovalOwner([
      { status: "running", run: { id: "guard", permission_mode: "approval-required" }, native: { nativeFrames: [requested] } },
      { status: "queued", run: { id: "safe", permission_mode: "safe-operations" } },
    ]);

    expect(owner?.runId).toBe("guard");
    expect(owner?.sessionGrantAllowed).toBe(true);
  });

  test("a Safe operations owner hides the session grant when a Guard follow-up is queued", () => {
    const owner = selectPendingApprovalOwner([
      { status: "running", run: { id: "safe", permission_mode: "safe-operations" }, native: { nativeFrames: [requested] } },
      { status: "queued", run: { id: "guard", permission_mode: "approval-required" } },
    ]);

    expect(owner?.runId).toBe("safe");
    expect(owner?.sessionGrantAllowed).toBe(false);
  });
});
