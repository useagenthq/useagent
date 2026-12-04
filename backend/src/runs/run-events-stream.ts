import type { RunStatus } from "../db/schema";
import { bus, channel, type BusEvent } from "../worker-events";
import type { SseStream } from "../util/sse";
import { assertNever } from "../util/exhaustive";
import { getRun, getStepsApi, type ApiStep } from "./repo";
import { turnStream, type DeltaKind } from "./turn-stream";
import {
  getNativeFramesSince,
  subscribeNative,
  type NativeFrame,
} from "./native-events";

// The run stream and thread stream close when this queue limit is exceeded, so
// the browser reconnects and replays from the database instead of buffering
// without limit.
export const MAX_QUEUE = 20_000;

export interface RunEventReplay {
  steps(runId: string): Promise<ApiStep[]>;
  nativeFrames(runId: string, afterSeq: number): Promise<NativeFrame[]>;
  run(runId: string): Promise<{ status: RunStatus } | null | undefined>;
}

const defaultReplay: RunEventReplay = {
  steps: getStepsApi,
  nativeFrames: getNativeFramesSince,
  run: getRun,
};

// A live assistant-text delta AND a versioned native frame are multiplexed
// onto the SAME queue as bus events, so ALL frames are written by the single
// drain loop below in order.
type OutEvent =
  | BusEvent
  | { type: "delta"; delta: string; kind?: DeltaKind }
  | { type: "native"; frame: NativeFrame };

export function startRunEventStream(
  stream: SseStream,
  runId: string,
  cursorSeq: number,
  replay: RunEventReplay = defaultReplay,
): () => void {
  // idx → content fingerprint of the LAST version sent. Updates (same idx,
  // enriched code_json) must pass; only true duplicates are suppressed.
  const emitted = new Map<number, string>();
  // Native-frame dedupe: eventId → the highest seq already sent. A revision
  // (same eventId, higher seq) passes; a replay/live overlap is suppressed.
  const nativeSeen = new Map<string, number>();
  const queue: OutEvent[] = [];
  let wake: (() => void) | null = null;

  const wakeUp = (): void => {
    if (wake) {
      wake();
      wake = null;
    }
  };
  const push = (ev: OutEvent): void => {
    if (stream.closed) return;
    if (queue.length >= MAX_QUEUE) {
      // Bound memory: drop the connection so the browser reconnects to a fresh
      // authoritative snapshot instead of buffering without limit.
      stream.close();
      return;
    }
    queue.push(ev);
    wakeUp();
  };
  bus.on(channel(runId), push);
  // Live-typing narration: each delta an engine publishes is forwarded as a
  // distinct `event: delta` frame. Old clients (which only listen for `step`
  // / `done`) ignore it — contract-compatible.
  const unsubscribeDeltas = turnStream.subscribe(runId, (delta, kind) =>
    push({ type: "delta", delta, kind }),
  );
  // Live native frames (lossless capture projection). Old clients ignore the
  // `event: native` type — additive, contract-compatible.
  const unsubscribeNative = subscribeNative(runId, (frame) =>
    push({ type: "native", frame }),
  );

  // Emit a native frame if it advances its eventId's seq (dedupe overlap).
  const sendNative = (frame: NativeFrame): void => {
    if ((nativeSeen.get(frame.eventId) ?? -1) >= frame.seq) return;
    nativeSeen.set(frame.eventId, frame.seq);
    stream.sendEvent("native", frame);
  };

  // Drive replay + the live loop OUTSIDE start() so the response streams
  // immediately (start resolving isn't gated on the whole run finishing).
  void (async () => {
    // Replay everything already persisted (subscribed first, so no gap).
    for (const step of await replay.steps(runId)) {
      if (stream.closed) return;
      emitted.set(step.idx, `${step.id}|${step.code_json ?? ""}`);
      stream.sendEvent("step", step);
    }

    // Replay the native lane from the client's cursor (ordered by seq;
    // already deduped by native id in the store). Subscribed before this, so
    // a frame persisted during replay arrives on the live queue and the
    // seq-dedupe suppresses the overlap.
    for (const frame of await replay.nativeFrames(runId, cursorSeq)) {
      if (stream.closed) return;
      sendNative(frame);
    }

    // If the run already finished, close immediately after replay.
    const snapshot = await replay.run(runId);
    if (snapshot && (snapshot.status === "completed" || snapshot.status === "failed")) {
      stream.sendEvent("done", { id: runId, status: snapshot.status });
      return stream.close();
    }

    // Live loop.
    while (!stream.closed) {
      if (queue.length === 0) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
      while (queue.length > 0 && !stream.closed) {
        const ev = queue.shift()!;
        switch (ev.type) {
          case "step": {
            // Same idx may arrive again with enriched code_json (tool output
            // attached in place) — forward it; skip only true duplicates.
            const fp = `${ev.step.id}|${ev.step.code_json ?? ""}`;
            if (emitted.get(ev.step.idx) === fp) continue;
            emitted.set(ev.step.idx, fp);
            stream.sendEvent("step", ev.step);
            continue;
          }
          case "delta":
            stream.sendEvent("delta", { delta: ev.delta, kind: ev.kind });
            continue;
          case "native":
            sendNative(ev.frame);
            continue;
          case "end":
            stream.sendEvent("done", { id: runId, status: ev.status });
            return stream.close();
          default:
            assertNever(ev);
        }
      }
    }
  })().catch((err) => {
    console.error(`[run-events] stream ${runId} failed:`, err);
    stream.close();
  });

  return () => {
    bus.off(channel(runId), push);
    unsubscribeDeltas();
    unsubscribeNative();
    wakeUp();
  };
}
