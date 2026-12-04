import { expect, spyOn, test } from "bun:test";
import {
  makeNativeFrame,
  publishNativeFrame,
  subscribeNative,
  type NativeFrame,
} from "./native-events";

test("native publication guards throwing listeners", () => {
  const runId = "native-bus-run";
  const frame = makeNativeFrame({
    eventId: "native-event",
    seq: 0,
    provider: "opencode",
    eventType: "part.text",
    sessionId: null,
    parentSessionId: null,
    messageId: null,
    partId: null,
    callId: null,
    payloadText: null,
  });
  const error = new Error("native listener failed");
  const seen: NativeFrame[] = [];
  const logged = spyOn(console, "error").mockImplementation(() => {});
  const offThrowing = subscribeNative(runId, () => { throw error; });
  const offLater = subscribeNative(runId, (value) => seen.push(value));
  try {
    expect(() => publishNativeFrame(runId, frame)).not.toThrow();
    expect(seen).toEqual([frame]);
    expect(logged).toHaveBeenCalledTimes(1);
    expect(logged).toHaveBeenCalledWith(
      "[native-events] listener threw for run native-bus-run:",
      error,
    );
  } finally {
    offThrowing();
    offLater();
    logged.mockRestore();
  }
});
