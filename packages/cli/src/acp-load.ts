import { RequestError, type SessionUpdate } from "@agentclientprotocol/sdk";
import { AgentClientError } from "@useagent/agent-client/api";
import { fleetRunUrl } from "@useagent/agent-client/fleet";
import { parseNativeFrame } from "@useagent/agent-client/wire";
import type { ThreadEventReader } from "./acp-http";
import { createNativeTextState, nativeText, record, REFUSED_STATUSES, waitForReconnect } from "./acp-stream";
import { AcpToolState } from "./acp-tools";

type HistoryRequest = {
  baseUrl: string;
  apiKey: string;
  threadId: string;
  events: ThreadEventReader;
  reconnectDelays: readonly number[];
  timeoutMs?: number;
};

type History = { latestRunId: string; updates: SessionUpdate[] };

function assistantChunk(text: string): SessionUpdate {
  return { sessionUpdate: "agent_message_chunk", content: { type: "text", text } };
}

function collectHistory(
  request: HistoryRequest,
  signal: AbortSignal,
  onProgress: (hasSnapshot: boolean) => void,
): Promise<History | undefined> {
  // Publish only a finished replay. A reconnect gets a fresh snapshot, including
  // any native rows that were revised while the previous connection was open.
  const complete = Promise.withResolvers<History>();
  const runs = new Map<string, {
    row: Record<string, unknown>;
    text: ReturnType<typeof createNativeTextState>;
    tools: AcpToolState;
    seen: Map<string, number>;
    updates: SessionUpdate[];
    hasText: boolean;
  }>();
  let snapshotThreadId: string | undefined;
  let finished = false;
  const reading = request.events({
    baseUrl: request.baseUrl,
    apiKey: request.apiKey,
    threadId: request.threadId,
    runId: request.threadId,
    signal,
    onFrame(event, payload) {
      if (finished || signal.aborted) return;
      const { threadId, runs: snapshotRuns } = payload;
      const snapshot = event === "snapshot" && typeof threadId === "string" && Array.isArray(snapshotRuns);
      if (snapshot) snapshotThreadId = threadId;
      onProgress(snapshotThreadId !== undefined);
      if (snapshot) {
        for (const value of snapshotRuns) {
          const row = record(value);
          if (typeof row?.id !== "string" || !row.id || runs.has(row.id)) continue;
          runs.set(row.id, {
            row, text: createNativeTextState(), tools: new AcpToolState(),
            seen: new Map(), updates: [], hasText: false,
          });
        }
      } else if (event === "native" && typeof payload.runId === "string") {
        const run = runs.get(payload.runId);
        if (!run || run.row.child_session === true) return;
        const frame = parseNativeFrame(payload.frame);
        if (!frame || !Number.isSafeInteger(frame.seq) || !record(frame.payload)) return;
        if ((run.seen.get(frame.eventId) ?? -1) >= frame.seq) return;
        run.seen.set(frame.eventId, frame.seq);
        const text = nativeText(frame, run.text);
        if (text) {
          run.updates.push(assistantChunk(text));
          run.hasText = true;
        }
        const tool = run.tools.project(frame);
        if (tool) run.updates.push(tool);
      } else if (event === "history-end" && payload.threadId === snapshotThreadId && runs.size > 0) {
        finished = true;
        const updates: SessionUpdate[] = [];
        let latestRunId = "";
        for (const [runId, { row, updates: turn, tools, hasText }] of runs) {
          latestRunId = runId;
          if (row.child_session === true) continue;
          if (typeof row.prompt === "string" && row.prompt) {
            updates.push({ sessionUpdate: "user_message_chunk", content: { type: "text", text: row.prompt } });
          }
          if (row.status === "completed" || row.status === "failed") {
            for (const update of turn) updates.push(update);
            if (row.status === "completed" && !hasText && typeof row.summary === "string" && row.summary) {
              updates.push(assistantChunk(row.summary));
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
            updates.push(assistantChunk(`This run is still going. Follow it in the UseAgent web app: ${webUrl}`));
          }
        }
        complete.resolve({ latestRunId, updates });
      }
    },
  });
  return Promise.race([complete.promise, reading.then(() => undefined)]);
}

export async function readAcpHistory(request: HistoryRequest): Promise<History> {
  const controller = new AbortController();
  const deadline = Promise.withResolvers<History>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let hasSnapshot = false;
  const resetDeadline = (receivedSnapshot: boolean) => {
    hasSnapshot = receivedSnapshot;
    clearTimeout(timer);
    timer = setTimeout(() => {
      const message = hasSnapshot
        ? "This UseAgent server did not mark the end of the conversation history. It may be older than this CLI. session/resume still works."
        : "Timed out reading UseAgent conversation history";
      deadline.reject(RequestError.internalError(undefined, message));
      controller.abort();
    }, request.timeoutMs ?? 30_000);
  };
  resetDeadline(false);
  try {
    const read = async () => {
      for (let attempt = 0; attempt <= request.reconnectDelays.length; attempt++) {
        if (attempt > 0) await waitForReconnect(request.reconnectDelays[attempt - 1]!, controller.signal);
        if (controller.signal.aborted) break;
        try {
          const history = await collectHistory(request, controller.signal, resetDeadline);
          if (history) return history;
        } catch (error) {
          if (error instanceof AgentClientError && REFUSED_STATUSES.has(error.status)) throw error;
        } finally {
          hasSnapshot = false;
        }
      }
      throw RequestError.internalError(undefined, "Lost the UseAgent conversation history stream");
    };
    return await Promise.race([read(), deadline.promise]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
