import type { SessionUpdate } from "@agentclientprotocol/sdk";
import { AgentClientError } from "@useagent/agent-client/api";
import { fleetRunUrl } from "@useagent/agent-client/fleet";
import { decodeApiRun, parseNativeFrame, type ApiRun, type ApiStep, type NativeFrame } from "@useagent/agent-client/wire";
import type { ThreadEventReader } from "./acp-http";
import { record, REFUSED_STATUSES, waitForReconnect } from "./acp-stream";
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

function savedChildSessions(steps: readonly ApiStep[]): Set<string> {
  const children = new Set<string>();
  for (const step of steps) {
    if (!step.code_json) continue;
    try {
      const code = record(JSON.parse(step.code_json));
      const ids = record(code?.native);
      const child = ids?.childSessionID ?? ids?.childSessionId;
      if (typeof child === "string" && child) children.add(child);
    } catch {
      // Older steps can contain plain text instead of JSON.
    }
  }
  return children;
}

function assistantChunk(text: string): SessionUpdate {
  return { sessionUpdate: "agent_message_chunk", content: { type: "text", text } };
}

/** The whole history, undefined when the connection ended before it was read, or null when the server
 *  does not mark where it ends: waiting for that would hold the editor until a time limit. */
function collectHistory(
  request: HistoryRequest,
  signal: AbortSignal,
  onFrameReceived: () => void,
): Promise<History | null | undefined> {
  // Publish only a finished replay. A reconnect gets a fresh snapshot, including
  // any native rows that were revised while the previous connection was open.
  const complete = Promise.withResolvers<History | null>();
  const runs = new Map<string, {
    row: ApiRun;
    toolEventSeq: Map<string, number>;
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
      if (snapshot && payload.historyEnd !== true) {
        finished = true;
        complete.resolve(null);
      } else if (snapshot) {
        snapshotThreadId = threadId;
        decodedRuns = snapshotRuns.map(decodeApiRun).filter((run): run is ApiRun => run !== null);
        for (const row of decodedRuns) {
          if (runs.has(row.id)) continue;
          runs.set(row.id, {
            row, toolEventSeq: new Map(), toolFrames: [], childSessions: savedChildSessions(row.steps),
          });
        }
      } else if (event === "native" && typeof payload.runId === "string") {
        const run = runs.get(payload.runId);
        if (!run || run.row.child_session === true) return;
        const frame = parseNativeFrame(payload.frame);
        if (!frame || !Number.isSafeInteger(frame.seq) || !record(frame.payload)) return;
        const { parentSessionId, sessionId } = frame.native;
        if (parentSessionId && sessionId && parentSessionId !== sessionId) run.childSessions.add(sessionId);
        if (!frame.eventType.startsWith("part.tool") && !frame.eventType.startsWith("t3.activity.tool.")) return;
        const previous = run.toolEventSeq.get(frame.eventId);
        if (previous !== undefined && previous >= frame.seq) return;
        // Keep successive updates to a tool even when they reuse an event ID.
        run.toolEventSeq.set(frame.eventId, frame.seq);
        run.toolFrames.push(frame);
      } else if (event === "history-end" && snapshotThreadId !== undefined && threadId === snapshotThreadId) {
        finished = true;
        const updates: SessionUpdate[] = [];
        for (const [runId, { row, toolFrames, childSessions }] of runs) {
          if (row.child_session === true) continue;
          const prompt = cleanStoredPrompt(row.prompt);
          if (prompt) {
            updates.push({ sessionUpdate: "user_message_chunk", content: { type: "text", text: prompt } });
          }
          const tools = new AcpToolState(runId);
          const calls = new Map<string, SessionUpdate[]>();
          // A later lifecycle frame can identify an earlier frame's session as a child.
          for (const frame of toolFrames.sort((a, b) => a.seq - b.seq)) {
            const { parentSessionId, sessionId } = frame.native;
            if (parentSessionId !== null || (sessionId && childSessions.has(sessionId))) continue;
            const update = tools.project(frame);
            if (update?.sessionUpdate === "tool_call") calls.set(update.toolCallId, [update]);
            if ((row.status === "completed" || row.status === "failed") && update?.sessionUpdate === "tool_call_update") {
              calls.get(update.toolCallId)?.push(update);
            }
          }
          if (row.status === "failed") {
            for (const call of calls.values()) updates.push(...call);
            updates.push(...tools.closingUpdates("failed"));
          } else if (row.status === "completed") {
            // A settled run settles its calls too, even when a terminal tool frame was not saved.
            for (const [toolCallId, call] of calls) {
              const finished = tools.finishedCall(toolCallId);
              if (finished) updates.push(finished);
              else updates.push(...call);
            }
            updates.push(...tools.closingUpdates("completed"));
          } else {
            for (const toolCallId of calls.keys()) {
              const call = tools.finishedCall(toolCallId);
              if (call) updates.push(call);
            }
          }
          if (row.status === "completed" || row.status === "failed") {
            if (row.summary?.trim()) updates.push(assistantChunk(row.summary));
          } else {
            const webUrl = fleetRunUrl(request.baseUrl, request.threadId);
            updates.push(assistantChunk(`This run is still going. Follow it in the UseAgent web app: ${webUrl}`));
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
          if (history !== undefined) return history ?? undefined;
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
