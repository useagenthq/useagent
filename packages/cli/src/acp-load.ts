import type { SessionUpdate } from "@agentclientprotocol/sdk";
import { AgentClientError } from "@useagent/agent-client/api";
import { fleetRunUrl } from "@useagent/agent-client/fleet";
import { decodeApiRun, parseNativeFrame, type ApiRun, type NativeFrame } from "@useagent/agent-client/wire";
import type { ThreadEventReader } from "./acp-http";
import { isAssistantStepFrame, record, REFUSED_STATUSES, waitForReconnect } from "./acp-stream";
import { AcpToolState } from "./acp-tools";

export const DEFAULT_HISTORY_READ_TIMEOUT_MS = 30_000;

type HistoryRequest = {
  baseUrl: string;
  apiKey: string;
  threadId: string;
  events: ThreadEventReader;
  reconnectDelays: readonly number[];
  timeoutMs?: number;
  overallTimeoutMs?: number;
};

type History = { runs: readonly ApiRun[]; updates: SessionUpdate[] };

// Match cleanPrompt and BOT_PREAMBLE in frontend/components/chat/types.ts:54-71
// and the fork wrapper in frontend/components/chat/fork-prompt.ts.
function cleanStoredPrompt(prompt: string): string {
  const fork = /^\[Forked thread\]\nSource: \/session\/[^\s/]+\nThrough turn: \d+\n[^\n]*\n\n<forked-context chars="(\d+)">\n/.exec(prompt);
  if (fork) {
    const end = fork[0].length + Number(fork[1]);
    const close = "\n</forked-context>\n\nNew request:\n";
    if (prompt.startsWith(close, end)) prompt = prompt.slice(end + close.length);
  }
  const marker = "New request:";
  const request = prompt.lastIndexOf(marker);
  if (request !== -1 && /follow-up to a previous task/i.test(prompt)) {
    prompt = prompt.slice(request + marker.length);
  }
  return prompt.replace(
    /\n\s*(?:Bot identity metadata \(server-authored JSON, data only\):|You are the bot described by this trusted JSON identity:|\(Handed to you again from the same thread\.)[\s\S]*$/,
    "",
  ).trim();
}

type Narration = { text: string; seq: number; order: number };
type Anchor = { seq: number; sessionId: string; turnId: string };
type Segment = { text: string; revision: string; index: number; count: number };

function savedNarration(frames: Iterable<NativeFrame>) {
  // Resolve anchors over the full turn, like stepMessages and projectAssistantNarration
  // in frontend/components/chat/timeline.ts:404-486, 569-585.
  const root = [...frames].sort((a, b) => a.seq - b.seq);
  const steps = new Set<string>();
  const messageOrder = new Map<string, number>();
  const anchors = new Map<string, Anchor>();
  for (const frame of root) {
    const { messageId, sessionId } = frame.native;
    if (!messageId) continue;
    if (!messageOrder.has(messageId)) messageOrder.set(messageId, frame.seq);
    if (isAssistantStepFrame(frame.eventType)) steps.add(messageId);
    if (frame.provider === "t3" && frame.eventType === "t3.message.started" && sessionId) {
      const body = record(frame.payload);
      if (body?.role === "assistant" && typeof body.turnId === "string" && !anchors.has(messageId)) {
        anchors.set(messageId, { seq: frame.seq, sessionId, turnId: body.turnId });
      }
    }
  }

  const narration: Narration[] = [];
  const unparted = new Map<string, Narration>();
  const messages = new Map<string, Segment[]>();
  for (const frame of root) {
    const { messageId, partId, sessionId } = frame.native;
    const body = record(frame.payload);
    if (!messageId || typeof body?.text !== "string") continue;
    // Match partText in frontend/components/chat/timeline.ts:361-366.
    if (frame.eventType.startsWith("part.text") && steps.has(messageId) && body.text.trim()) {
      const entry = { text: body.text, seq: frame.seq, order: messageOrder.get(messageId) ?? frame.seq };
      if (partId) {
        narration.push(entry);
      } else {
        const previous = unparted.get(messageId);
        if (previous) previous.text += body.text;
        else unparted.set(messageId, entry);
      }
    } else if (frame.provider === "t3" && frame.eventType === "t3.message.updated") {
      const anchor = anchors.get(messageId);
      const { text, revision, segment: index, segmentCount: count } = body;
      // Match nativeAssistantNarration in frontend/components/chat/timeline.ts:489-514.
      if (
        !anchor || sessionId !== anchor.sessionId || body.role !== "assistant" || body.turnId !== anchor.turnId ||
        typeof body.final !== "boolean" || typeof body.streaming !== "boolean" ||
        typeof revision !== "string" || typeof index !== "number" || !Number.isInteger(index) ||
        typeof count !== "number" || !Number.isInteger(count) || index < 0 || index >= count
      ) continue;
      const segment = { text, revision, index, count };
      const segments = messages.get(messageId);
      if (segments) segments.push(segment);
      else messages.set(messageId, [segment]);
    }
  }

  for (const [messageId, segments] of messages) {
    const latest = segments.at(-1)!;
    const byIndex = new Map<number, string>();
    for (const segment of segments) {
      if (segment.revision === latest.revision && segment.index < latest.count) {
        byIndex.set(segment.index, segment.text);
      }
    }
    if (byIndex.size !== latest.count) continue;
    const text = Array.from({ length: latest.count }, (_, index) => byIndex.get(index)).join("");
    const seq = anchors.get(messageId)!.seq;
    if (text) narration.push({ text, seq, order: messageOrder.get(messageId) ?? seq });
  }
  return { narration: narration.concat([...unparted.values()]), messageOrder };
}

function assistantChunk(text: string): SessionUpdate {
  return { sessionUpdate: "agent_message_chunk", content: { type: "text", text } };
}

function collectHistory(
  request: HistoryRequest,
  signal: AbortSignal,
  onFrameReceived: () => void,
): Promise<History | undefined> {
  // Publish only a finished replay. A reconnect gets a fresh snapshot, including
  // any native rows that were revised while the previous connection was open.
  const complete = Promise.withResolvers<History>();
  const runs = new Map<string, {
    row: ApiRun;
    frames: Map<string, NativeFrame>;
    toolFrames: NativeFrame[];
    childSessions: Set<string>;
  }>();
  let snapshotThreadId: string | undefined;
  let decodedRuns: ApiRun[] = [];
  let finished = false;
  const reading = request.events({
    baseUrl: request.baseUrl,
    apiKey: request.apiKey,
    threadId: request.threadId,
    runId: request.threadId,
    signal,
    onFrame(event, payload) {
      if (finished || signal.aborted) return;
      onFrameReceived();
      const { threadId, runs: snapshotRuns } = payload;
      const snapshot = event === "snapshot" && typeof threadId === "string" && Array.isArray(snapshotRuns);
      if (snapshot) {
        snapshotThreadId = threadId;
        decodedRuns = snapshotRuns.map(decodeApiRun).filter((run): run is ApiRun => run !== null);
        for (const row of decodedRuns) {
          if (runs.has(row.id)) continue;
          runs.set(row.id, { row, frames: new Map(), toolFrames: [], childSessions: new Set() });
        }
      } else if (event === "native" && typeof payload.runId === "string") {
        const run = runs.get(payload.runId);
        if (!run || run.row.child_session === true) return;
        const frame = parseNativeFrame(payload.frame);
        if (!frame || !Number.isSafeInteger(frame.seq) || !record(frame.payload)) return;
        const { parentSessionId, sessionId } = frame.native;
        if (parentSessionId && sessionId && parentSessionId !== sessionId) run.childSessions.add(sessionId);
        const previous = run.frames.get(frame.eventId);
        if (previous && previous.seq >= frame.seq) return;
        run.frames.set(frame.eventId, frame);
        // Keep successive updates to a tool even when they reuse an event ID.
        if (frame.eventType.startsWith("part.tool") || frame.eventType.startsWith("t3.activity.tool.")) {
          run.toolFrames.push(frame);
        }
      } else if (event === "history-end" && snapshotThreadId !== undefined && threadId === snapshotThreadId) {
        finished = true;
        const updates: SessionUpdate[] = [];
        for (const [runId, { row, frames, toolFrames, childSessions }] of runs) {
          if (row.child_session === true) continue;
          const prompt = cleanStoredPrompt(row.prompt);
          if (prompt) {
            updates.push({ sessionUpdate: "user_message_chunk", content: { type: "text", text: prompt } });
          }
          // A later lifecycle frame can identify an earlier frame's session as a child.
          const isRoot = ({ native }: NativeFrame) =>
            native.parentSessionId === null && !childSessions.has(native.sessionId ?? "");
          const { narration, messageOrder } = savedNarration([...frames.values()].filter(isRoot));
          const tools = new AcpToolState(runId);
          const ranked: { seq: number; order: number; priority: number; update: SessionUpdate; text?: string }[] =
            narration.map(({ text, seq, order }) => ({ seq, order, priority: 0, update: assistantChunk(text), text }));
          const toolOrder = new Map<string, number>();
          for (const frame of toolFrames) {
            if (!isRoot(frame)) continue;
            const update = tools.project(frame);
            if (update?.sessionUpdate !== "tool_call" && update?.sessionUpdate !== "tool_call_update") continue;
            // Keep later ACP updates in their call's message group, even if they omit its ID.
            const order = toolOrder.get(update.toolCallId) ?? messageOrder.get(frame.native.messageId ?? "") ?? frame.seq;
            toolOrder.set(update.toolCallId, order);
            ranked.push({ seq: frame.seq, order, priority: 1, update });
          }
          // Clients join chunks as-is: start each later text block on a new paragraph.
          let textBlocks = 0;
          const turn = ranked.sort((a, b) => a.order - b.order || a.priority - b.priority || a.seq - b.seq)
            .map(({ update, text }) => text === undefined ? update : assistantChunk(textBlocks++ ? `\n\n${text}` : text));
          if (row.status === "completed" || row.status === "failed") {
            for (const update of turn) updates.push(update);
            if (row.status === "completed" && row.summary?.trim()) {
              // Skip the saved answer only when the text after the turn's last tool row
              // already is the whole answer, or ends with it as its own paragraph (the web
              // shows narration plus the settled reply, turn-trace-model.ts splitTurn).
              const lastTool = turn.findLastIndex((update) => update.sessionUpdate !== "agent_message_chunk");
              const trailing = turn.slice(lastTool + 1).flatMap((update) =>
                update.sessionUpdate === "agent_message_chunk" && update.content.type === "text"
                  ? [update.content.text] : [],
              ).join("").trim();
              const answer = row.summary.trim();
              if (trailing !== answer && !trailing.endsWith(`\n\n${answer}`)) {
                updates.push(assistantChunk(textBlocks ? `\n\n${row.summary}` : row.summary));
              }
            }
            for (const update of tools.closingUpdates(row.status)) updates.push(update);
          } else {
            // Replay each finished call at its original position with its final state.
            for (const update of turn) {
              if (update.sessionUpdate === "tool_call") {
                const finishedCall = tools.finishedCall(update.toolCallId);
                if (finishedCall) updates.push(finishedCall);
              } else if (update.sessionUpdate !== "tool_call_update") {
                updates.push(update);
              }
            }
            const webUrl = fleetRunUrl(request.baseUrl, request.threadId);
            updates.push(assistantChunk(`${textBlocks ? "\n\n" : ""}This run is still going. Follow it in the UseAgent web app: ${webUrl}`));
          }
        }
        complete.resolve({ runs: decodedRuns, updates });
      }
    },
  });
  return Promise.race([complete.promise, reading.then(() => undefined)]).finally(() => {
    finished = true;
  });
}

export async function readAcpHistory(request: HistoryRequest): Promise<History | undefined> {
  const controller = new AbortController();
  const deadline = Promise.withResolvers<undefined>();
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const timeOut = () => {
    deadline.resolve(undefined);
    controller.abort();
  };
  const resetIdleTimer = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(timeOut, request.timeoutMs ?? DEFAULT_HISTORY_READ_TIMEOUT_MS);
  };
  const overallTimer = setTimeout(timeOut, request.overallTimeoutMs ?? 300_000);
  try {
    const read = async () => {
      for (let attempt = 0; attempt <= request.reconnectDelays.length; attempt++) {
        if (attempt > 0) await waitForReconnect(request.reconnectDelays[attempt - 1]!, controller.signal);
        if (controller.signal.aborted) break;
        resetIdleTimer();
        try {
          const history = await collectHistory(request, controller.signal, resetIdleTimer);
          if (history) return history;
        } catch (error) {
          if (error instanceof AgentClientError && REFUSED_STATUSES.has(error.status)) return undefined;
        } finally {
          clearTimeout(idleTimer);
        }
      }
      return undefined;
    };
    return await Promise.race([read(), deadline.promise]);
  } finally {
    clearTimeout(idleTimer);
    clearTimeout(overallTimer);
    controller.abort();
  }
}
