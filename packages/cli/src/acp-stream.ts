import { parseNativeFrame } from "@useagent/agent-client/wire";

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function runProgressIdentity(
  event: string,
  payload: Record<string, unknown>,
  runId: string,
): string | null {
  if (event === "native" && payload.runId === runId) {
    const frame = parseNativeFrame(payload.frame);
    return frame ? `native:${frame.eventId}:${frame.seq}` : null;
  }
  if (event === "delta" && payload.runId === runId) {
    return `delta:${JSON.stringify(payload)}`;
  }
  if (event === "done" && payload.runId === runId && typeof payload.status === "string") {
    return `done:${payload.status}`;
  }
  if (event === "run") {
    const run = record(payload.run);
    return run?.id === runId ? `run:${JSON.stringify(run)}` : null;
  }
  if (event === "canonical") {
    const canonical = record(payload.event);
    if (canonical?.runId !== runId) return null;
    return typeof canonical.deliverySeq === "number"
      ? `canonical:${canonical.deliverySeq}`
      : `canonical:${JSON.stringify(canonical)}`;
  }
  return null;
}

export function waitForReconnect(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}
