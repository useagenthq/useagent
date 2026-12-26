import { parseNativeFrame, type NativeFrame } from "@useagent/agent-client/wire";

export function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** A revoked key or a deleted thread: asking again changes nothing. */
export const REFUSED_STATUSES: ReadonlySet<number | undefined> = new Set([401, 403, 404]);

function appendOnlyText(
  prior: Map<string, string>,
  eventId: string,
  text: string,
): string | null {
  const before = prior.get(eventId) ?? "";
  if (text === before) return null;
  prior.set(eventId, text);
  if (!text.startsWith(before)) return before ? null : text;
  return text.slice(before.length) || null;
}

type NativeTextState = {
  readonly prior: Map<string, string>;
  readonly stepMessages: Set<string>;
  readonly t3Anchors: Map<string, { sessionId: string | null; turnId: string }>;
};

/** A frame that marks its message as assistant work (frontend/components/chat/timeline.ts:569-585). */
export function isAssistantStepFrame(eventType: string): boolean {
  return ["part.step", "part.tool", "part.subtask", "part.reasoning"].some((type) => eventType.startsWith(type));
}

export function createNativeTextState(): NativeTextState {
  return { prior: new Map(), stepMessages: new Set(), t3Anchors: new Map() };
}

export function nativeText(frame: NativeFrame, state: NativeTextState): string | null {
  if (frame.native.parentSessionId !== null) return null;
  const body = record(frame.payload);
  if (!body) return null;
  const messageId = frame.native.messageId;

  // Keep this small rule in sync with frontend/components/chat/timeline.ts:569-585
  // and :681. Bare text messages are prompt/memory context; assistant narration
  // belongs to messages that also carry a step/tool/subtask/reasoning frame.
  if (messageId && isAssistantStepFrame(frame.eventType)) {
    state.stepMessages.add(messageId);
    return null;
  }
  if (frame.provider === "t3" && frame.eventType === "t3.message.started" && messageId) {
    if (typeof body.turnId === "string") {
      state.t3Anchors.set(messageId, {
        sessionId: frame.native.sessionId,
        turnId: body.turnId,
      });
    }
    return null;
  }

  let text: unknown;
  if (frame.eventType.startsWith("part.text")) {
    if (!messageId || !state.stepMessages.has(messageId)) return null;
    text = body.text;
  } else if (frame.provider === "t3" && frame.eventType === "t3.message.updated") {
    const anchor = messageId ? state.t3Anchors.get(messageId) : null;
    if (
      !anchor ||
      body.role !== "assistant" ||
      body.turnId !== anchor.turnId ||
      frame.native.sessionId !== anchor.sessionId
    ) return null;
    text = body.text;
  }
  return typeof text === "string" ? appendOnlyText(state.prior, frame.eventId, text) : null;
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
