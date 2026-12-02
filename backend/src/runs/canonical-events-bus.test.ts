import { expect, spyOn, test } from "bun:test";
import { CANONICAL_SCHEMA_VERSION } from "@useagent/agent-harness/canonical";
import {
  publishCanonicalizationComplete,
  publishDelivered,
  subscribeCanonicalizationComplete,
  subscribeCanonicalThread,
  type CanonicalizationComplete,
  type DeliveredCanonicalEvent,
} from "./canonical-events";

test("canonical event publication guards throwing listeners", () => {
  const threadId = "canonical-event-thread";
  const delivered: DeliveredCanonicalEvent = {
    schemaVersion: CANONICAL_SCHEMA_VERSION,
    eventId: "canonical-event",
    seq: 0,
    runId: "canonical-run",
    threadId,
    ts: 1,
    identity: { provider: "opencode" },
    kind: "message.delta",
    messageId: "message-1",
    text: "hello",
    deliverySeq: 1,
    revision: 0,
  };
  const error = new Error("canonical listener failed");
  const seen: DeliveredCanonicalEvent[] = [];
  const logged = spyOn(console, "error").mockImplementation(() => {});
  const offThrowing = subscribeCanonicalThread(threadId, () => { throw error; });
  const offLater = subscribeCanonicalThread(threadId, (value) => seen.push(value));
  try {
    expect(() => publishDelivered([delivered])).not.toThrow();
    expect(seen).toEqual([delivered]);
    expect(logged).toHaveBeenCalledTimes(1);
    expect(logged).toHaveBeenCalledWith(
      "[canonical-events] listener threw for thread canonical-event-thread:",
      error,
    );
  } finally {
    offThrowing();
    offLater();
    logged.mockRestore();
  }
});

test("canonical completion publication guards throwing listeners", () => {
  const threadId = "canonical-complete-thread";
  const complete: CanonicalizationComplete = {
    runId: "canonical-run",
    threadId,
    sourceFrameMax: 4,
    sourceStepCount: 3,
    degraded: false,
    lostFrames: 0,
  };
  const error = new Error("completion listener failed");
  const seen: CanonicalizationComplete[] = [];
  const logged = spyOn(console, "error").mockImplementation(() => {});
  const offThrowing = subscribeCanonicalizationComplete(threadId, () => { throw error; });
  const offLater = subscribeCanonicalizationComplete(threadId, (value) => seen.push(value));
  try {
    expect(() => publishCanonicalizationComplete(complete)).not.toThrow();
    expect(seen).toEqual([complete]);
    expect(logged).toHaveBeenCalledTimes(1);
    expect(logged).toHaveBeenCalledWith(
      "[canonical-complete] listener threw for thread canonical-complete-thread:",
      error,
    );
  } finally {
    offThrowing();
    offLater();
    logged.mockRestore();
  }
});
