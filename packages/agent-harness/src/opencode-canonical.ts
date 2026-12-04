/**
 * OpenCode -> Canonical translator.
 *
 * PURE + additive: maps the OpenCode native event stream (frames) AND the durable
 * step projection into the provider-neutral {@link CanonicalAgentEvent} vocabulary.
 * It changes nothing else - the existing native lane keeps flowing; this runs
 * ALONGSIDE it. Nothing downstream branches on provider names once this exists.
 *
 * TWO principles the tests enforce:
 *  1. LOSSLESS AT THE TRANSPORT BOUNDARY - child-session text/reasoning is preserved
 *     (emitted with its child/session identity + a child.started that names the
 *     session as a child); the translator NEVER decides what to hide. View reducers
 *     (buildTimelineFromCanonical) apply display policy.
 *  2. EXPLICIT SOURCE-EVENT ACCOUNTING - every source frame/step yields a recorded
 *     disposition (the canonical kinds it produced, or a NAMED suppression reason).
 *     There are no silent `continue` drops; the test asserts full accounting.
 */
import {
  ACP_COMMANDS_EVENT_TYPE,
  CANONICAL_SCHEMA_VERSION,
  PLATFORM_EVENT_LANES,
  SESSION_STARTED_EVENT_TYPE,
  parseAcpCommandsFrame,
  parseSessionStartedFrame,
  type CanonicalAgentEvent,
  type CanonicalChildState,
  type CanonicalEventBody,
  type CanonicalEventKind,
  type CanonicalPlanEntry,
} from "./canonical";
import {
  t3ActivityKind,
  t3DelegationKind,
  t3DelegationTargetIds,
  t3Errored,
  t3Payload,
  t3Preview,
  t3ToolCallId,
  t3ToolDuration,
  t3ToolName,
  t3ToolServer,
  t3ToolStatus,
} from "./opencode-t3";
import type {
  Disposition,
  OpenCodeFrame,
  OpenCodeStep,
  TranslateCtx,
  TranslateResult,
} from "./opencode-types";
import {
  boundedPreview,
  canonicalChildState,
  firstString,
  recordValue as rec,
  stepFinishUsage,
  stringValue as str,
} from "./opencode-values";
import { markerFromUseAgent } from "./useagent-context-marker";
import { t3TaskDisplayTitle } from "./t3-tool";

export type {
  Disposition,
  OpenCodeFrame,
  OpenCodeStep,
  TranslateCtx,
  TranslateResult,
} from "./opencode-types";

const TASK_CHILD_ID = /<task\s+id="(ses_[^"]+)"/;
const TASK_RESULT = /<task_result>\s*([\s\S]*?)\s*<\/task_result>/;

/** The provider identity of a task-launched child: the task tool's own
 *  `state.metadata.sessionId`, else the `<task id="ses_*">` output marker, else
 *  the launching callId. Provider identifiers only - never display text. */
function taskChildId(
  state: Record<string, unknown> | null,
  callId: string | null,
): string | null {
  const metadata = rec(state?.metadata);
  return (
    firstString(metadata?.sessionId, metadata?.sessionID) ??
    TASK_CHILD_ID.exec(str(state?.output) ?? "")?.[1] ??
    callId
  );
}
const PLAN_STATUSES = new Set<CanonicalPlanEntry["status"]>([
  "pending",
  "in_progress",
  "completed",
  "cancelled",
]);

function planEntries(value: unknown): CanonicalPlanEntry[] | null {
  const input = rec(value);
  const todos = input?.todos;
  if (!Array.isArray(todos)) return null;

  const entries: CanonicalPlanEntry[] = [];
  for (const [index, value] of todos.entries()) {
    const todo = rec(value);
    const text = firstString(todo?.content, todo?.title, todo?.text)?.trim();
    if (!text) continue;
    const rawStatus = str(todo?.status);
    entries.push({
      id: firstString(todo?.id)?.trim() || `${index}-${text}`,
      text,
      status: rawStatus && PLAN_STATUSES.has(rawStatus as CanonicalPlanEntry["status"])
        ? rawStatus as CanonicalPlanEntry["status"]
        : "pending",
    });
  }
  return entries.length > 0 ? entries : null;
}

function childResult(
  activity: Record<string, unknown> | null,
  payload: Record<string, unknown> | null,
): string | undefined {
  const data = rec(payload?.data);
  const item = rec(data?.item);
  const raw = firstString(
    payload?.detail,
    payload?.output,
    data?.detail,
    data?.output,
    item?.detail,
    item?.output,
    activity?.detail,
  );
  const taskResult = raw ? TASK_RESULT.exec(raw)?.[1]?.trim() : undefined;
  return boundedPreview(taskResult, t3Preview(activity, payload));
}

/**
 * Translate an OpenCode session (native frames + durable steps) into a canonical
 * event stream + full source-event accounting. Stateful over the stream; `seq` on
 * the output is useAgent's own dense monotonic cursor (the provider seq is preserved
 * in `identity.nativeSeq`).
 */
export function translateOpenCode(
  frames: readonly OpenCodeFrame[],
  ctx: TranslateCtx,
  steps: readonly OpenCodeStep[] = [],
): TranslateResult {
  const state = createTranslationState(frames, ctx);
  scanChildIdentities(state);
  scanChildMetadata(state);
  scanOrderingAndT3Lifecycle(state);
  translateFrames(state);
  translateSteps(state, steps);
  return { events: state.events, accounting: state.accounting };
}

interface ChildSeed { title?: string; prompt?: string; role?: string; model?: string }
interface ChildActivity { summary?: string; lastToolName?: string; usage?: Record<string, number> }
type EventIdentity = Partial<CanonicalAgentEvent["identity"]>;

interface OpenCodeTranslationState {
  ctx: TranslateCtx;
  tsOf: (seq: number) => number;
  orderedFrames: OpenCodeFrame[];
  childSessions: Set<string>;
  childParent: Map<string, string>;
  taskChildIdByCallId: Map<string, string>;
  explicitChildIdsByCallId: Map<string, Set<string>>;
  childSeed: Map<string, ChildSeed>;
  childActivity: Map<string, ChildActivity>;
  msgOrderKey: Map<string, number>;
  partMessage: Map<string, string>;
  emittedChild: Set<string>;
  seenTaskCall: Set<string>;
  seenChild: Set<string>;
  seenTool: Set<string>;
  seenT3Tool: Set<string>;
  authoritativeT3LifecycleIds: Set<string>;
  t3TaskToolUseIds: Set<string>;
  events: CanonicalAgentEvent[];
  accounting: Disposition[];
  cursor: number;
}

// Return or initialize the pre-scanned metadata for one provider child id.
function seedOf(state: OpenCodeTranslationState, id: string): ChildSeed {
  const existing = state.childSeed.get(id);
  if (existing) return existing;
  const created: ChildSeed = {};
  state.childSeed.set(id, created);
  return created;
}

// Accumulated REAL child activity, updated as the stream is walked: latest
// tool summary/name from the child's own tool parts, cumulative typed usage
// summed from its part.step-finish frames (mirrors how the fleet ledger sums
// the same counters).
function activityOf(state: OpenCodeTranslationState, id: string): ChildActivity {
  const existing = state.childActivity.get(id);
  if (existing) return existing;
  const created: ChildActivity = {};
  state.childActivity.set(id, created);
  return created;
}

// Merged snapshot of everything REAL known about one child right now. `over`
// carries frame-authoritative fields (e.g. the task tool's lifecycle status)
// that win over accumulated values; usage is copied so later accumulation
// never mutates an already-emitted event.
function childStateOf(
  state: OpenCodeTranslationState,
  childId: string,
  over: CanonicalChildState = {},
): CanonicalChildState | undefined {
  const seed = state.childSeed.get(childId);
  const live = state.childActivity.get(childId);
  const merged: CanonicalChildState = {
    ...(live?.summary ? { summary: live.summary } : {}),
    ...(live?.lastToolName ? { lastToolName: live.lastToolName } : {}),
    ...(live?.usage ? { usage: { ...live.usage } } : {}),
    ...(seed?.prompt ? { prompt: seed.prompt } : {}),
    ...(seed?.role ? { role: seed.role } : {}),
    ...(seed?.model ? { model: seed.model } : {}),
    ...over,
  };
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function pushEvent(
  state: OpenCodeTranslationState,
  id: string,
  provider: string,
  body: CanonicalEventBody,
  ident: EventIdentity = {},
  suffix = "",
): CanonicalEventKind {
  const { tsOf } = state;
  state.events.push({
    schemaVersion: CANONICAL_SCHEMA_VERSION,
    eventId: `${state.ctx.runId}:${id}${suffix}`,
    seq: state.cursor,
    runId: state.ctx.runId,
    threadId: state.ctx.threadId,
    ts: tsOf(state.cursor),
    identity: { provider, nativeEventId: id, ...ident },
    ...body,
  });
  state.cursor++;
  return body.kind;
}

// Announce a child session once (lossless: names the session a child so reducers
// can route its parts; does not itself hide anything). Carries the pre-scanned
// real metadata (title, agent role, model) when the frames provided it.
function ensureChild(
  state: OpenCodeTranslationState,
  produced: CanonicalEventKind[],
  frame: OpenCodeFrame,
): void {
  const sid = frame.native.sessionId;
  if (!sid || !state.childSessions.has(sid) || state.emittedChild.has(sid)) return;
  state.emittedChild.add(sid);
  const title = state.childSeed.get(sid)?.title;
  const childState = childStateOf(state, sid);
  produced.push(pushEvent(state, `childsess:${sid}`, frame.provider, {
    kind: "child.started",
    childId: sid,
    parentChildId: frame.native.parentSessionId ?? state.childParent.get(sid),
    ...(title ? { title } : {}),
    ...(childState ? { state: childState } : {}),
  }, {
    nativeSessionId: sid,
    nativeParentSessionId: frame.native.parentSessionId ?? state.childParent.get(sid),
  }));
}

function createTranslationState(
  frames: readonly OpenCodeFrame[],
  ctx: TranslateCtx,
): OpenCodeTranslationState {
  const state: OpenCodeTranslationState = {
    ctx,
    tsOf: ctx.ts ?? ((seq: number) => seq),
    orderedFrames: frames.toSorted((a, b) => a.seq - b.seq),
    childSessions: new Set(),
    childParent: new Map(),
    taskChildIdByCallId: new Map(),
    explicitChildIdsByCallId: new Map(),
    childSeed: new Map(),
    childActivity: new Map(),
    msgOrderKey: new Map(),
    partMessage: new Map(),
    emittedChild: new Set(),
    seenTaskCall: new Set(),
    seenChild: new Set(),
    seenTool: new Set(),
    seenT3Tool: new Set(),
    authoritativeT3LifecycleIds: new Set(),
    t3TaskToolUseIds: new Set(),
    events: [],
    accounting: [],
    cursor: 0,
  };
  return state;
}

function scanChildIdentities(state: OpenCodeTranslationState): void {
  // Child sessions: any session linked to a parent (task fan-out). Established
  // LOSSLESSLY via child.started so reducers - not the translator - decide hiding.
  for (const f of state.orderedFrames) {
    if (
      f.native.parentSessionId &&
      f.native.sessionId &&
      f.native.parentSessionId !== f.native.sessionId
    ) {
      state.childSessions.add(f.native.sessionId);
      state.childParent.set(f.native.sessionId, f.native.parentSessionId);
    }
  }

  // Resolve one stable child identity for every task call before translating
  // any lifecycle revision. OpenCode may reveal the real child session only on
  // completion; without this pre-scan the running frame uses callId while the
  // completion uses ses_*, splitting one child into two cards.
  for (const f of state.orderedFrames) {
    const p = rec(f.payload);
    const callId = f.native.callId;
    const explicitChildId = firstString(p?.childSessionId);
    if (callId && explicitChildId) {
      const childIds = state.explicitChildIdsByCallId.get(callId) ?? new Set<string>();
      childIds.add(explicitChildId);
      state.explicitChildIdsByCallId.set(callId, childIds);
    }
    if (!callId || !f.eventType.startsWith("part.tool") || p?.tool !== "task") continue;
    const resolved = taskChildId(rec(p.state), null);
    if (resolved) state.taskChildIdByCallId.set(callId, resolved);
    else if (!state.taskChildIdByCallId.has(callId)) state.taskChildIdByCallId.set(callId, callId);
  }
}

function scanChildMetadata(state: OpenCodeTranslationState): void {
  // Pre-scanned REAL child metadata, keyed by provider child id: the child's own
  // session-lifecycle frame carries its title; the parent task-tool frames carry
  // the child's session id, agent role (`input.subagent_type`) and model
  // (`state.metadata.model.modelID`). Pre-scanning after scanChildIdentities has
  // resolved child sessions lets establishment events carry this regardless of
  // frame arrival order. Fields the frames do not carry stay absent - nothing is
  // fabricated.
  for (const f of state.orderedFrames) {
    const p = rec(f.payload);
    const sid = f.native.sessionId;
    if (sid && state.childSessions.has(sid) && f.eventType.startsWith("session")) {
      const title = firstString(p?.title);
      if (title) seedOf(state, sid).title = title;
    }
    if (f.eventType.startsWith("part.tool") && p?.tool === "task") {
      const toolState = rec(p.state);
      const callId = f.native.callId;
      const childId = callId
        ? state.taskChildIdByCallId.get(callId) ?? taskChildId(toolState, callId)
        : taskChildId(toolState, null);
      if (!childId) continue;
      const seed = seedOf(state, childId);
      const title = firstString(p.title, toolState?.title);
      if (title && !seed.title) seed.title = title;
      const role = firstString(rec(toolState?.input)?.subagent_type);
      if (role) seed.role = role;
      const prompt = firstString(rec(toolState?.input)?.prompt);
      if (prompt) seed.prompt = prompt;
      const model = firstString(rec(rec(toolState?.metadata)?.model)?.modelID);
      if (model) seed.model = model;
    }
  }
}

function scanOrderingAndT3Lifecycle(state: OpenCodeTranslationState): void {
  // Message-anchored ordering (mirrors buildTimeline): min seq per messageId (the
  // stable step-start anchor) + partId->messageId, so step tool events can be
  // emitted in the SAME order the legacy timeline places them.
  for (const f of state.orderedFrames) {
    const mid = f.native.messageId;
    if (mid) {
      const prev = state.msgOrderKey.get(mid);
      if (prev === undefined || f.seq < prev) state.msgOrderKey.set(mid, f.seq);
      if (f.native.partId) state.partMessage.set(f.native.partId, mid);
    }
  }

  for (const f of state.orderedFrames) {
    if (!f.eventType.startsWith("t3.activity.")) continue;
    const activity = rec(f.payload);
    const activityKind = t3ActivityKind(f.eventType, activity);
    const payload = t3Payload(activity);
    if (activityKind.startsWith("task.")) {
      const taskId = firstString(payload?.taskId, f.native.callId);
      const toolUseId = firstString(payload?.toolUseId, payload?.toolCallId);
      if (taskId) state.authoritativeT3LifecycleIds.add(taskId);
      if (toolUseId) {
        state.t3TaskToolUseIds.add(toolUseId);
        state.authoritativeT3LifecycleIds.add(toolUseId);
      }
    } else if (activityKind.startsWith("tool.")) {
      state.authoritativeT3LifecycleIds.add(t3ToolCallId(f, activity, payload));
    }
  }
}

interface FrameTranslation {
  frame: OpenCodeFrame;
  payload: Record<string, unknown> | null;
  eventType: string;
  produced: CanonicalEventKind[];
  ident: EventIdentity;
}

function translatePlatformFrame(
  state: OpenCodeTranslationState,
  current: FrameTranslation,
): string | undefined {
  const { frame: f, payload: p, eventType: et, produced, ident } = current;
  const marker = markerFromUseAgent(et, p);
  if (marker) {
    // Carry the originating frame verbatim so the frontend reconstructs the FULL
    // typed TimelineMarker with the SAME parser the legacy native lane uses (H3):
    // no fabrication, deep-equal marker nodes.
    produced.push(pushEvent(state, f.eventId, f.provider, { kind: "context.marker", ...marker, sourceEventType: et, ...(p ? { sourcePayload: p } : {}) }, ident));
  }
  else if (et === "delivery.failed") {
    const destination = str(p?.destination) ?? "external destination";
    const deliveryKind = str(p?.delivery_kind) ?? "delivery";
    const reason = str(p?.reason) ?? "permanent delivery failure";
    produced.push(pushEvent(state, f.eventId, f.provider, {
      kind: "harness.error",
      message: `${destination} ${deliveryKind} failed permanently: ${reason}`,
      fatal: false,
    }, ident));
  }
  else if (et === "artifact.created" || et === "artifact.delivered") {
    const artifactId = str(p?.id);
    const name = str(p?.name);
    const sha256 = str(p?.sha256);
    const contentType = str(p?.content_type);
    const bytes = typeof p?.size_bytes === "number" ? p.size_bytes : null;
    if (!(artifactId && name && sha256 && contentType && bytes !== null)) return `${et} without a complete artifact descriptor`;
    const artifact = { artifactId, bytes, sha256, contentType };
    if (et === "artifact.created") {
      produced.push(pushEvent(state, f.eventId, f.provider, { kind: "artifact.created", artifact, name }, ident));
    } else {
      produced.push(pushEvent(state, f.eventId, f.provider, {
        kind: "artifact.delivered",
        artifact,
        name,
        destination: str(p?.destination) ?? "unknown",
      }, ident));
    }
  }
  else if (et === "secrets.injected") produced.push(pushEvent(state, f.eventId, f.provider, { kind: "session.metadata", metadata: { secretsInjected: true } }, ident));
  else produced.push(pushEvent(state, f.eventId, f.provider, { kind: "harness.warning", message: "unmapped UseAgent event", rawEventType: et, rawPayload: f.payload }, ident));
  return undefined;
}

function translateQuestionFrame(
  state: OpenCodeTranslationState,
  current: FrameTranslation,
): string | undefined {
  const { frame: f, payload: p, eventType: et, produced, ident } = current;
  if (et === "question.asked") {
    const questionId = str(p?.id);
    const rawQuestions = Array.isArray(p?.questions) ? p.questions : [];
    const questions = rawQuestions.flatMap((raw) => {
      const question = rec(raw);
      if (!question || typeof question.question !== "string") return [];
      const options = Array.isArray(question.options)
        ? question.options.flatMap((rawOption) => {
            const option = rec(rawOption);
            return option && typeof option.label === "string"
              ? [{
                  label: option.label,
                  ...(typeof option.description === "string"
                    ? { description: option.description }
                    : {}),
                }]
              : [];
          })
        : [];
      return [{
        ...(typeof question.header === "string" ? { header: question.header } : {}),
        prompt: question.question,
        options,
        multiple: question.multiple === true,
        custom: question.custom !== false,
      }];
    });
    const first = questions[0];
    if (!questionId || !first || questions.length !== rawQuestions.length) return "malformed question request";
    produced.push(pushEvent(state, f.eventId, f.provider, {
      kind: "question.requested",
      questionId,
      prompt: first.prompt,
      options: first.options.map((option) => option.label),
      questions,
    }, ident));
    return undefined;
  }
  const questionId = str(p?.requestID);
  const answers = Array.isArray(p?.answers)
    ? p.answers.flatMap((raw) =>
        Array.isArray(raw) && raw.every((answer) => typeof answer === "string")
          ? [raw as string[]]
          : [],
      )
    : [];
  if (!questionId) return "question resolution without requestID";
  const rejected = et === "question.rejected";
  produced.push(pushEvent(state, f.eventId, f.provider, {
    kind: "question.resolved",
    questionId,
    answer: rejected ? "Rejected" : answers.flat().join(", "),
    answers,
    status: rejected ? "rejected" : "answered",
  }, ident));
  return undefined;
}

function translateT3MessageFrame(
  state: OpenCodeTranslationState,
  current: FrameTranslation,
): string | undefined {
  const { frame: f, payload: p, eventType: et, produced, ident } = current;
  const messageId = f.native.messageId;
  if (et === "t3.message.started") {
    if (!f.native.sessionId || !messageId || typeof p?.role !== "string" || typeof p?.turnId !== "string") {
      return "malformed t3 message anchor";
    }
    produced.push(pushEvent(state, f.eventId, f.provider, {
      kind: "message.started",
      messageId,
      role: p.role,
      turnId: p.turnId,
    }, { ...ident, nativeParentSessionId: f.native.parentSessionId }));
    return undefined;
  }
  if (
    !f.native.sessionId ||
    !messageId ||
    typeof p?.role !== "string" ||
    typeof p?.turnId !== "string" ||
    typeof p?.text !== "string" ||
    typeof p?.revision !== "string" ||
    !Number.isInteger(p?.segment) ||
    !Number.isInteger(p?.segmentCount) ||
    (p?.segment as number) < 0 ||
    (p?.segmentCount as number) <= 0 ||
    (p?.segment as number) >= (p?.segmentCount as number) ||
    typeof p?.final !== "boolean" ||
    typeof p?.streaming !== "boolean"
  ) return "malformed t3 message snapshot segment";
  produced.push(pushEvent(state, f.eventId, f.provider, {
    kind: "message.delta",
    messageId,
    text: p.text,
    role: p.role,
    turnId: p.turnId,
    snapshot: {
      revision: p.revision,
      segment: p.segment as number,
      segmentCount: p.segmentCount as number,
      final: p.final,
      streaming: p.streaming,
    },
  }, { ...ident, nativeParentSessionId: f.native.parentSessionId }));
  return undefined;
}

function emitT3ChildActivity(
  state: OpenCodeTranslationState,
  current: FrameTranslation,
  activityKind: string,
  activity: Record<string, unknown> | null,
  payload: Record<string, unknown> | null,
  preview: string | undefined,
  childId: string,
  title: string | undefined,
  launchToolCallId: string | undefined,
  terminal: boolean,
  errored: boolean,
  childState: CanonicalChildState | undefined,
): void {
  const { frame: f, produced, ident } = current;
  if (activityKind.endsWith(".started")) {
    state.seenChild.add(childId);
    state.emittedChild.add(childId);
    produced.push(pushEvent(state, f.eventId, f.provider, {
      kind: "child.started",
      childId,
      title,
      ...(launchToolCallId ? { launchToolCallId } : {}),
      ...(childState ? { state: childState } : {}),
    }, ident, "#child-start"));
  } else if (terminal) {
    produced.push(pushEvent(state, f.eventId, f.provider, {
      kind: "child.completed",
      childId,
      status: errored ? "error" : "ok",
      result: childResult(activity, payload),
      ...(childState ? { state: childState } : {}),
    }, ident, "#child-done"));
  } else {
    produced.push(pushEvent(state, f.eventId, f.provider, {
      kind: "child.updated",
      childId,
      status: preview ?? firstString(payload?.status) ?? "running",
      ...(childState ? { state: childState } : {}),
    }, ident, "#child-upd"));
  }
}

function emitT3ToolActivity(
  state: OpenCodeTranslationState,
  current: FrameTranslation,
  activityKind: string,
  activity: Record<string, unknown> | null,
  payload: Record<string, unknown> | null,
  preview: string | undefined,
  callId: string,
  name: string,
  title: string | undefined,
  terminal: boolean,
  errored: boolean,
): void {
  const { frame: f, produced, ident } = current;
  const server = t3ToolServer(payload, activity?.summary);
  const nativeStatus = t3ToolStatus(payload);
  const durationMs = t3ToolDuration(payload);
  const start = (): void => {
    state.seenT3Tool.add(callId);
    produced.push(pushEvent(state, f.eventId, f.provider, {
      kind: "tool.started",
      toolCallId: callId,
      name,
      title,
      ...(server ? { server } : {}),
      ...(nativeStatus ? { nativeStatus } : {}),
      ...(durationMs === undefined ? {} : { durationMs }),
    }, ident, "#tool-start"));
  };
  if (activityKind.endsWith(".started")) {
    start();
  } else if (terminal) {
    if (!state.seenT3Tool.has(callId)) start();
    produced.push(pushEvent(state, f.eventId, f.provider, {
      kind: "tool.completed",
      toolCallId: callId,
      status: errored ? "error" : "ok",
      ...(preview ? { preview } : {}),
      ...(errored && preview ? { error: preview } : {}),
      ...(nativeStatus ? { nativeStatus } : {}),
      ...(durationMs === undefined ? {} : { durationMs }),
    }, ident, "#tool-done"));
  } else {
    if (!state.seenT3Tool.has(callId)) start();
    produced.push(pushEvent(state, f.eventId, f.provider, {
      kind: "tool.progress",
      toolCallId: callId,
      ...(preview ? { preview } : {}),
      ...(nativeStatus ? { nativeStatus } : {}),
      ...(durationMs === undefined ? {} : { durationMs }),
    }, ident, "#tool-prog"));
  }
}

function translateT3ChildMessage(
  state: OpenCodeTranslationState,
  current: FrameTranslation,
  activityKind: string,
  payload: Record<string, unknown> | null,
): string | undefined {
  const { frame: f, produced, ident } = current;
  const childId = firstString(payload?.childSessionId, payload?.agentId);
  const messageId = firstString(payload?.messageId, payload?.itemId, f.native.messageId);
  const text = str(payload?.text) ?? "";
  const completed = activityKind.endsWith(".completed") || payload?.status === "completed";
  const streamKind = str(payload?.streamKind);
  if (!childId || !messageId) return "t3 child message without child or message identity";
  if (streamKind === "reasoning_text") {
    produced.push(pushEvent(state, f.eventId, f.provider, {
      kind: "reasoning.delta",
      messageId,
      text,
    }, ident, "#reasoning"));
    if (completed) {
      produced.push(pushEvent(state, f.eventId, f.provider, {
        kind: "reasoning.completed",
        messageId,
      }, ident, "#reasoning-done"));
    }
  } else {
    produced.push(pushEvent(state, f.eventId, f.provider, {
      kind: "message.started",
      messageId,
    }, ident, "#message-start"));
    produced.push(pushEvent(state, f.eventId, f.provider, {
      kind: "message.delta",
      messageId,
      text,
    }, ident, "#message"));
    if (completed) {
      produced.push(pushEvent(state, f.eventId, f.provider, {
        kind: "message.completed",
        messageId,
      }, ident, "#message-done"));
    }
  }
  return undefined;
}

function translateT3TaskActivity(
  state: OpenCodeTranslationState,
  current: FrameTranslation,
  activityKind: string,
  activity: Record<string, unknown> | null,
  payload: Record<string, unknown> | null,
  preview: string | undefined,
): string | undefined {
  const f = current.frame;
  const nativeTaskId = firstString(payload?.taskId, f.native.callId);
  const launchToolCallId = firstString(payload?.toolUseId, payload?.toolCallId) ?? undefined;
  const isAgentTask = payload?.agentKind === "agent";
  const title = t3TaskDisplayTitle({
    title: payload?.title,
    role: payload?.role,
    taskId: nativeTaskId,
    summary: activity?.summary,
    agent: isAgentTask,
  });
  const errored = t3Errored(activityKind, activity, payload);
  const terminal = activityKind.endsWith(".completed") || activityKind.endsWith(".error") || activityKind.endsWith(".failed");
  const childState = canonicalChildState(payload);
  if (isAgentTask && !nativeTaskId) return "t3 agent task without provider child identity";
  if (isAgentTask && nativeTaskId) {
    emitT3ChildActivity(state, current, activityKind, activity, payload, preview, nativeTaskId, title, launchToolCallId, terminal, errored, childState);
  } else {
    const callId = nativeTaskId ?? firstString(activity?.id, f.eventId) ?? f.eventId;
    emitT3ToolActivity(state, current, activityKind, activity, payload, preview, callId, title ?? "task", title, terminal, errored);
  }
  return undefined;
}

function translateT3ToolActivity(
  state: OpenCodeTranslationState,
  current: FrameTranslation,
  activityKind: string,
  activity: Record<string, unknown> | null,
  payload: Record<string, unknown> | null,
  preview: string | undefined,
): string | undefined {
  const { frame: f, produced, ident } = current;
  const callId = t3ToolCallId(f, activity, payload);
  const itemType = str(payload?.itemType);
  const explicitChildId = firstString(payload?.childSessionId, payload?.taskId);
  const delegationKind = t3DelegationKind(payload);
  if (itemType === "collab_agent_tool_call" && state.t3TaskToolUseIds.has(callId)) {
    return "duplicate t3 collaboration wrapper (task lifecycle is authoritative)";
  }
  if (itemType === "collab_agent_tool_call" && delegationKind === "spawn" && explicitChildId) {
    // A collaboration wrapper is a child only when the transport provides
    // a real child session/task identity. Tool/activity ids identify the
    // wrapper call, not a child, and must never be promoted to child ids.
    const title = firstString(activity?.summary, payload?.summary, payload?.title) ?? undefined;
    const errored = t3Errored(activityKind, activity, payload);
    const terminal = activityKind.endsWith(".completed") ||
      activityKind.endsWith(".error") ||
      activityKind.endsWith(".failed") ||
      activityKind.endsWith(".denied");
    emitT3ChildActivity(state, current, activityKind, activity, payload, preview, explicitChildId, title, callId, terminal, errored, canonicalChildState(payload));
    return undefined;
  }
  if (itemType === "collab_agent_tool_call" && delegationKind !== null) {
    const name = t3ToolName(payload, activity?.summary);
    const title = firstString(activity?.summary, payload?.summary) ?? undefined;
    const errored = t3Errored(activityKind, activity, payload);
    const terminal = activityKind.endsWith(".completed") ||
      activityKind.endsWith(".error") ||
      activityKind.endsWith(".failed") ||
      activityKind.endsWith(".denied");
    emitT3ToolActivity(state, current, activityKind, activity, payload, preview, callId, name, title, terminal, errored);
    if (terminal && delegationKind !== "spawn") {
      produced.push(pushEvent(state, f.eventId, f.provider, {
        kind: "delegation.control",
        delegationKind,
        toolCallId: callId,
        targetChildIds: t3DelegationTargetIds(payload),
        status: errored ? "error" : "ok",
      }, ident, "#delegation-control"));
    }
    return undefined;
  }
  if (itemType === "collab_agent_tool_call" && explicitChildId) {
    return "ambiguous t3 collaboration wrapper without delegation kind";
  }
  const name = t3ToolName(payload, activity?.summary);
  const title = firstString(activity?.summary, payload?.summary) ?? undefined;
  const errored = t3Errored(activityKind, activity, payload);
  const terminal = activityKind.endsWith(".completed") || activityKind.endsWith(".error") || activityKind.endsWith(".failed") || activityKind.endsWith(".denied");
  emitT3ToolActivity(state, current, activityKind, activity, payload, preview, callId, name, title, terminal, errored);
  const owningChildId = payload?.timelineBypass === true
    ? firstString(payload?.taskId, payload?.childSessionId, payload?.agentId)
    : firstString(payload?.taskId);
  if (owningChildId && state.seenChild.has(owningChildId)) {
    const childSummary = preview ?? `Running ${name}`;
    produced.push(pushEvent(state, f.eventId, f.provider, {
      kind: "child.updated",
      childId: owningChildId,
      status: childSummary,
      state: canonicalChildState(payload, {
        summary: childSummary,
        lastToolName: name,
      }),
    }, ident, "#child-upd"));
  }
  return undefined;
}

function translateT3ActivityFrame(
  state: OpenCodeTranslationState,
  current: FrameTranslation,
): string | undefined {
  const { frame, payload: activity, eventType, produced, ident } = current;
  const activityKind = t3ActivityKind(eventType, activity);
  const payload = t3Payload(activity);
  const preview = t3Preview(activity, payload);
  if (activityKind.startsWith("context-window.")) return "t3 context-window diagnostic (not a timeline node)";
  if (activityKind.startsWith("child.message.")) return translateT3ChildMessage(state, current, activityKind, payload);
  if (activityKind.startsWith("task.")) return translateT3TaskActivity(state, current, activityKind, activity, payload, preview);
  if (activityKind.startsWith("tool.")) return translateT3ToolActivity(state, current, activityKind, activity, payload, preview);
  produced.push(pushEvent(state, frame.eventId, frame.provider, {
    kind: "harness.warning", message: "unmapped t3 activity",
    rawEventType: eventType, rawPayload: frame.payload,
  }, ident));
  return undefined;
}

function translateToolPart(
  state: OpenCodeTranslationState,
  current: FrameTranslation,
): void {
  const { frame: f, payload: p, eventType: et, produced, ident } = current;
  const callId = f.native.callId;
  const taskState = rec(p?.state);
  const explicitTaskChildId = firstString(
    p?.childSessionId,
    taskChildId(taskState, null),
  );
  // Pi emits one parent-owned task wrapper plus explicit part.subtask rows
  // for every real child. Only the rows with childSessionId own child
  // lifecycle; treating the wrapper as another child invents a shared
  // launch-call pseudo-child beside the real children. Retain the older
  // terminal shape when its task result names an actual child session.
  const isPiParentTaskWrapper = f.provider === "pi" &&
    et.startsWith("part.tool") &&
    p?.tool === "task" &&
    !explicitTaskChildId;
  const isTask = !isPiParentTaskWrapper &&
    (p?.tool === "task" || et.startsWith("part.subtask"));
  const todoPlan = p?.tool === "todowrite"
    ? planEntries(rec(p?.state)?.input ?? p?.input)
    : null;
  const terminal = et.endsWith(".completed") || et.endsWith(".error");
  const errored = et.endsWith(".error");
  if (todoPlan) {
    produced.push(pushEvent(state, f.eventId, f.provider, {
      kind: "plan.updated",
      entries: todoPlan,
    }, ident));
  } else if (isTask && callId) {
    const output = str(taskState?.output) ?? "";
    const childId = firstString(p?.childSessionId, state.taskChildIdByCallId.get(callId), callId)!;
    const childIdentity = firstString(p?.childSessionId, callId)!;
    const childIdent = p?.childSessionId
      ? {
          ...ident,
          nativeSessionId: childId,
          nativeParentSessionId: f.native.parentSessionId ?? f.native.sessionId ?? undefined,
        }
      : ident;
    // Frame-authoritative lifecycle status (the task tool's own state) wins;
    // the merged snapshot adds the accumulated child-session activity plus
    // the pre-scanned role/model, so the lifecycle events carry REAL state.
    const childState = childStateOf(state, childId, canonicalChildState(taskState) ?? {});
    if (!state.seenTaskCall.has(childIdentity)) {
      state.seenTaskCall.add(childIdentity);
      const launchAliases = state.explicitChildIdsByCallId.get(callId);
      const launchToolCallId = launchAliases && launchAliases.size > 1 ? undefined : callId;
      produced.push(pushEvent(state, f.eventId, f.provider, {
        kind: "child.started",
        childId,
        ...(launchToolCallId ? { launchToolCallId } : {}),
        title: firstString(p?.title, taskState?.title, state.childSeed.get(childId)?.title) ?? undefined,
        ...(childState ? { state: childState } : {}),
      }, childIdent, "#child-start"));
    }
    if (terminal) {
      const result = f.provider === "pi" && firstString(p?.childSessionId)
        ? boundedPreview(output)
        : TASK_RESULT.exec(output)?.[1]?.trim();
      produced.push(pushEvent(state, f.eventId, f.provider, {
        kind: "child.completed",
        childId,
        status: errored ? "error" : "ok",
        result: result || undefined,
        ...(childState ? { state: childState } : {}),
      }, childIdent, "#child-done"));
    } else {
      produced.push(pushEvent(state, f.eventId, f.provider, {
        kind: "child.updated",
        childId,
        status: "running",
        ...(childState ? { state: childState } : {}),
      }, childIdent, "#child-upd"));
    }
  } else if (callId && !state.seenTool.has(callId) && !terminal) {
    state.seenTool.add(callId);
    produced.push(pushEvent(state, f.eventId, f.provider, { kind: "tool.started", toolCallId: callId, name: str(p?.tool) ?? "tool" }, ident, "#tool-start"));
  } else if (terminal) {
    produced.push(pushEvent(state, f.eventId, f.provider, { kind: "tool.completed", toolCallId: callId ?? f.eventId, status: errored ? "error" : "ok" }, ident, "#tool-done"));
  } else {
    produced.push(pushEvent(state, f.eventId, f.provider, { kind: "tool.progress", toolCallId: callId ?? f.eventId }, ident, "#tool-prog"));
  }
  // Child ACTIVITY beat: a tool part owned by a child session updates that
  // child's accumulated summary/lastToolName (REAL payload fields only) and
  // emits child.updated so live cards move with the child's actual work.
  // Task parts are excluded above - their own child lifecycle is authoritative.
  const ownerSid = f.native.sessionId;
  if (ownerSid && state.childSessions.has(ownerSid) && !(isTask && callId)) {
    const live = activityOf(state, ownerSid);
    const st = rec(p?.state);
    const toolName = str(p?.tool);
    const preview = boundedPreview(st?.error, st?.title, st?.output);
    if (toolName) live.lastToolName = toolName;
    if (preview) live.summary = preview;
    const childState = childStateOf(state, ownerSid);
    produced.push(pushEvent(state, f.eventId, f.provider, {
      kind: "child.updated",
      childId: ownerSid,
      status: live.summary ?? "running",
      ...(childState ? { state: childState } : {}),
    }, ident, "#child-upd"));
  }
}

function translateStepFinish(
  state: OpenCodeTranslationState,
  current: FrameTranslation,
): string | undefined {
  const { frame: f, payload: p, produced, ident } = current;
  const mid = f.native.messageId;
  if (!mid) return "step-finish without messageId";
  produced.push(pushEvent(state, f.eventId, f.provider, { kind: "message.completed", messageId: mid }, ident));
  // A CHILD step-finish carries the step's real token/cost counters; sum
  // them into the child's cumulative usage and surface the new total via
  // child.updated (the message.completed above stays - reducers anchor
  // message lifecycle on it). An empty payload contributes nothing.
  const sid = f.native.sessionId;
  const usage = sid && state.childSessions.has(sid) ? stepFinishUsage(p) : undefined;
  if (sid && usage) {
    const live = activityOf(state, sid);
    live.usage = live.usage ?? {};
    for (const [key, value] of Object.entries(usage)) {
      live.usage[key] = (live.usage[key] ?? 0) + value;
    }
    const childState = childStateOf(state, sid);
    produced.push(pushEvent(state, f.eventId, f.provider, {
      kind: "child.updated",
      childId: sid,
      status: live.summary ?? "running",
      ...(childState ? { state: childState } : {}),
    }, ident, "#child-upd"));
  }
  return undefined;
}

function translateProviderFrame(
  state: OpenCodeTranslationState,
  current: FrameTranslation,
): string | undefined {
  const { frame: f, payload: p, eventType: et, produced, ident } = current;
  if (et === SESSION_STARTED_EVENT_TYPE) {
    // A real provider session was established: emit the session-identified `session.started`
    // carrying the ONE capability map the UI gates every surface on (no provider-name guess).
    // MUST precede the generic `session*` -> session.metadata branch (session.started also
    // starts with "session").
    const parsed = parseSessionStartedFrame(p);
    if (!parsed) return "session.started without a capabilities map";
    produced.push(pushEvent(state, f.eventId, f.provider, {
      kind: "session.started",
      capabilities: parsed.capabilities,
      ...(parsed.executionCapabilities
        ? { executionCapabilities: parsed.executionCapabilities }
        : {}),
      source: parsed.source ?? f.provider,
      ...(typeof parsed.resumed === "boolean" ? { resumed: parsed.resumed } : {}),
    }, ident));
  } else if (et === "pi.turn.started") {
    produced.push(pushEvent(state, f.eventId, f.provider, { kind: "turn.started" }, ident));
  } else if (et === "pi.turn.completed") {
    const stopReason = str(p?.stopReason);
    produced.push(pushEvent(state, f.eventId, f.provider, {
      kind: "turn.completed",
      ...(stopReason ? { stopReason } : {}),
    }, ident));
  } else if (et === "pi.turn.failed") {
    produced.push(pushEvent(state, f.eventId, f.provider, {
      kind: "harness.error",
      message: str(p?.error) ?? "Pi turn failed",
      fatal: true,
    }, ident));
  } else if (et.startsWith("session")) {
    produced.push(pushEvent(state, f.eventId, f.provider, { kind: "session.metadata", metadata: p ?? {} }, ident));
  } else if (et === "part.step-start") {
    // The message ANCHOR (lowest seq per message) - emitted losslessly so view
    // reducers can reproduce message-anchored ordering. Skipped only if it carries
    // no messageId (nothing to anchor).
    if (!f.native.messageId) return "step-start without messageId";
    produced.push(pushEvent(state, f.eventId, f.provider, { kind: "message.started", messageId: f.native.messageId }, ident));
  } else if (et === "part.step-finish") {
    return translateStepFinish(state, current);
  } else if (et.startsWith("part.text")) {
    const mid = f.native.messageId;
    if (!mid) return "text part without messageId";
    produced.push(pushEvent(state, f.eventId, f.provider, { kind: "message.delta", messageId: mid, text: str(p?.text) ?? "" }, ident));
  } else if (et.startsWith("part.reasoning")) {
    const mid = f.native.messageId ?? f.native.partId ?? f.eventId;
    if (et.endsWith(".completed")) produced.push(pushEvent(state, f.eventId, f.provider, { kind: "reasoning.completed", messageId: mid }, ident));
    else produced.push(pushEvent(state, f.eventId, f.provider, { kind: "reasoning.delta", messageId: mid, text: str(p?.text) ?? "" }, ident));
  } else if (et.startsWith("part.tool") || et.startsWith("part.subtask")) {
    translateToolPart(state, current);
  } else if (et === ACP_COMMANDS_EVENT_TYPE) {
    // An ACP session's native command-catalog REPLACEMENT, captured durably into the
    // provider-events lane. Emit it as a session-identified `commands.updated` (the
    // nativeSessionId comes from the frame identity built in translateFrame, so the client can
    // scope the catalog to the CURRENT session). An EMPTY catalog is a genuine empty
    // replacement, not a drop. One frame per session (upserted at capture), so the
    // stable eventId keeps re-canonicalization idempotent (latest revision wins).
    const parsed = parseAcpCommandsFrame(p);
    if (!parsed) return "acp.commands without a parseable catalog";
    produced.push(pushEvent(state, f.eventId, f.provider, {
      kind: "commands.updated",
      commands: parsed.catalog.map((c) => c.name),
      catalog: parsed.catalog,
      source: parsed.source ?? f.provider,
      ...(parsed.generation != null ? { generation: parsed.generation } : {}),
    }, ident));
  } else {
    produced.push(pushEvent(state, f.eventId, f.provider, { kind: "harness.warning", message: "unmapped opencode event", rawEventType: et, rawPayload: f.payload }, ident));
  }
  return undefined;
}

function translateFrame(state: OpenCodeTranslationState, f: OpenCodeFrame): void {
  const p = rec(f.payload);
  const et = f.eventType;
  const produced: CanonicalEventKind[] = [];
  const nativeSessionId = f.native.sessionId ?? undefined;
  const ident = {
    nativeSessionId,
    nativeParentSessionId: nativeSessionId
      ? f.native.parentSessionId ?? state.childParent.get(nativeSessionId)
      : undefined,
    nativeSeq: f.seq,
    nativeMessageId: f.native.messageId ?? undefined,
    nativePartId: f.native.partId ?? undefined,
  };
  let suppressed: string | undefined;

  if (et.startsWith("timing.")) {
    // Run-timing ledger frames (perf plan Phase 0) are developer diagnostics on
    // the durable lane - deliberately NOT timeline nodes. Suppressed BEFORE any
    // event emission (incl. child establishment) with a named reason so lossless
    // accounting still records them.
    state.accounting.push({ sourceId: f.eventId, kind: et, provider: f.provider, produced: [], suppressed: "run-timing diagnostic (not a timeline node)" });
    return;
  }

  const current: FrameTranslation = {
    frame: f,
    payload: p,
    eventType: et,
    produced,
    ident,
  };
  const structuredT3AgentTask = et.startsWith("t3.activity.") &&
    t3ActivityKind(et, p).startsWith("task.") &&
    t3Payload(p)?.agentKind === "agent";
  if (!structuredT3AgentTask) {
    ensureChild(state, produced, f); // lossless child-session establishment
  }

  if (f.provider === "useagent" || f.provider.startsWith(PLATFORM_EVENT_LANES.platform)) {
    suppressed = translatePlatformFrame(state, current);
  } else if (et === "question.asked" || et === "question.replied" || et === "question.rejected") {
    suppressed = translateQuestionFrame(state, current);
  } else if (et === "t3.message.started" || et === "t3.message.updated") {
    suppressed = translateT3MessageFrame(state, current);
  } else if (et.startsWith("t3.activity.")) {
    suppressed = translateT3ActivityFrame(state, current);
  } else {
    suppressed = translateProviderFrame(state, current);
  }

  state.accounting.push({ sourceId: f.eventId, kind: et, provider: f.provider, produced, ...(produced.length === 0 ? { suppressed } : {}) });
}

function translateFrames(state: OpenCodeTranslationState): void {
  // ── frame lane ──────────────────────────────────────────────────────────────
  for (const f of state.orderedFrames) translateFrame(state, f);
}

function stepKey(state: OpenCodeTranslationState, s: OpenCodeStep): [number, number] {
  const MAX = Number.MAX_SAFE_INTEGER;
  let partID: string | null = null, messageID: string | null = null;
  if (s.code_json) {
    try {
      const n = rec(JSON.parse(s.code_json))?.native as Record<string, unknown> | undefined;
      partID = str(n?.partID); messageID = str(n?.messageID);
    } catch { /* keep nulls */ }
  }
  const mid = (partID && state.partMessage.get(partID)) || messageID || null;
  const k0 = mid ? state.msgOrderKey.get(mid) ?? MAX : MAX;
  return [k0, s.idx];
}

function translateStep(
  state: OpenCodeTranslationState,
  s: OpenCodeStep,
  stepProvider: string,
): void {
  if (s.kind === "done") {
    state.accounting.push({ sourceId: s.id, kind: `step:${s.kind}`, provider: stepProvider, produced: [], suppressed: "terminal done step (not a timeline node)" });
    return;
  }
  let callID: string | null = null, errored = false, native: Record<string, unknown> | undefined, code: Record<string, unknown> | null = null;
  if (s.code_json) {
    try {
      code = rec(JSON.parse(s.code_json));
      native = rec(code?.native) ?? undefined;
      callID = str(native?.callID);
      errored = code?.error === true;
    } catch { /* keep defaults */ }
  }
  const ident = {
    nativeEventId: s.id, // step id = the reducer's node key + lookup handle
    nativeSessionId: str(native?.sessionID) ?? undefined,
    nativeParentSessionId: str(native?.parentSessionID) ?? undefined,
  };
  if (code?.source === "t3" && callID && state.authoritativeT3LifecycleIds.has(callID)) {
    state.accounting.push({
      sourceId: s.id,
      kind: `step:${s.kind}`,
      provider: stepProvider,
      produced: [],
      suppressed: "t3 provider activity lifecycle is authoritative",
    });
    return;
  }
  const todoPlan = str(code?.tool)?.toLowerCase() === "todowrite"
    ? planEntries(rec(code?.input))
    : null;
  if (todoPlan) {
    const produced = [pushEvent(state, `step:${s.id}`, stepProvider, {
      kind: "plan.updated",
      entries: todoPlan,
    }, ident)];
    state.accounting.push({ sourceId: s.id, kind: `step:${s.kind}`, provider: stepProvider, produced });
    return;
  }
  // Every non-done step is a tool ROW in the legacy timeline (command + file
  // alike), so it maps to tool.completed for node-equivalence. (A separate
  // file.changed for the editor pane is a later, additive refinement.)
  const toolCallId = callID ?? s.id;
  const stepToolName = code?.source === "t3" ? firstString(code?.tool, code?.name, s.chip, s.kind) : null;
  const stepPreview = code?.source === "t3"
    ? boundedPreview(code?.output, code?.summary, code?.error, s.label)
    : undefined;
  const produced: CanonicalEventKind[] = [];
  if (stepToolName) {
    const startBody: CanonicalEventBody = {
      kind: "tool.started",
      toolCallId,
      name: stepToolName,
      ...(s.label ? { title: s.label } : {}),
    };
    produced.push(pushEvent(state, `step:${s.id}`, stepProvider, startBody, ident, "#tool-start"));
  }
  const body: CanonicalEventBody = {
    kind: "tool.completed",
    toolCallId,
    status: errored ? "error" : "ok",
    ...(stepPreview ? { preview: stepPreview } : {}),
    ...(errored && stepPreview ? { error: stepPreview } : {}),
  };
  produced.push(pushEvent(state, `step:${s.id}`, stepProvider, body, ident));
  state.accounting.push({ sourceId: s.id, kind: `step:${s.kind}`, provider: stepProvider, produced });
}

function translateSteps(state: OpenCodeTranslationState, steps: readonly OpenCodeStep[]): void {
  // Tool ROWS in the legacy timeline come from the durable step projection, not the
  // frames. Emit a canonical tool.completed per non-`done` step (LOSSLESS: incl.
  // narration/boot pseudo-steps - the reducer applies display policy), ordered by the
  // SAME message-anchored key buildTimeline uses so the canonical seq preserves the
  // legacy timeline order. `done` steps are terminal markers (not timeline nodes) and
  // are explicitly accounted, not silently dropped.
  // Steps carry no provider of their own; attribute them to the run's engine (honest
  // provenance for claude/codex ACP tool rows, not a hardcoded "opencode").
  const stepProvider = state.ctx.engine ?? "opencode";
  const orderedSteps = steps
    .map((s, i) => ({ s, i, k: stepKey(state, s) }))
    .toSorted((a, b) => a.k[0] - b.k[0] || a.k[1] - b.k[1] || a.i - b.i);

  for (const { s } of orderedSteps) translateStep(state, s, stepProvider);
}
