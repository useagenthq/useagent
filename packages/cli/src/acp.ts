import {
  PROTOCOL_VERSION,
  RequestError,
  agent,
  methods,
  ndJsonStream,
  type AgentApp,
  type ContentBlock,
  type SessionUpdate,
  type Stream,
} from "@agentclientprotocol/sdk";
import { AgentClientError, createAgentClient } from "@useagent/agent-client/api";
import { fleetRunUrl } from "@useagent/agent-client/fleet";
import { parseNativeFrame } from "@useagent/agent-client/wire";
import { Readable, Writable } from "node:stream";
import packageJson from "../package.json";
import { readRunLifecycle, readThreadEvents, type RunLifecycleReader, type ThreadEventReader } from "./acp-http";
import { AcpSessionMap, acpSessionStateDir } from "./acp-sessions";
import { runProgressIdentity, waitForReconnect } from "./acp-stream";
import { AcpToolState } from "./acp-tools";
import { resolveBaseUrl } from "./config";
export type { RunLifecycleReader, ThreadEventReader } from "./acp-http";

type PromptInput = { readonly prompt: string; readonly idempotencyKey: string };

export interface AcpRunsClient {
  createRun(input: PromptInput): Promise<{ runId: string; status: string }>;
  reply(parentRunId: string, input: PromptInput): Promise<{ runId: string; status: string }>;
  getThread(rootRunId: string): Promise<{ runs: readonly { id: string }[] }>;
}

export interface AcpAgentDeps {
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly client?: AcpRunsClient;
  readonly readEvents?: ThreadEventReader;
  readonly readLifecycle?: RunLifecycleReader;
  readonly newSessionId?: () => string;
  readonly sessionStateDir?: string;
  readonly reconnectDelaysMs?: readonly number[];
  readonly snapshotSettleMs?: number;
  readonly lifecycleReadTimeoutMs?: number;
}

type ActivePrompt = { cancelled: boolean; cancel(): void };
type Session = {
  readonly id: string;
  threadId?: string;
  latestRunId?: string;
  resuming?: boolean;
  active?: ActivePrompt;
};

type TerminalStatus = "completed" | "failed";
const TERMINAL_STATUSES = new Set<TerminalStatus>(["completed", "failed"]);
/** Two minutes of waiting while nothing new arrives: the server can restart while a cloud run goes on. */
const DEFAULT_RECONNECT_DELAYS_MS = [500, 1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 30_000, 30_000] as const;
const DEFAULT_LIFECYCLE_READ_TIMEOUT_MS = 5_000;
/** A revoked key or a deleted thread: asking again changes nothing. */
const REFUSED_STATUSES: ReadonlySet<number | undefined> = new Set([401, 403, 404]);
function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function promptText(blocks: readonly ContentBlock[]): string {
  const parts = blocks.map((block) => {
    if (block.type === "text") return block.text;
    if (block.type === "resource_link") return block.uri;
    throw RequestError.invalidParams(
      { contentType: block.type },
      `UseAgent ACP does not support ${block.type} prompt blocks`,
    );
  });
  const text = parts.join("\n").trim();
  if (!text) throw RequestError.invalidParams(undefined, "The prompt must contain text or a resource URI");
  return text;
}

function rejectMcpServers(servers: readonly unknown[] | undefined): void {
  if (servers && servers.length > 0) {
    throw RequestError.invalidParams(undefined, "UseAgent ACP does not accept client MCP servers");
  }
}

function validSessionId(value: string): boolean {
  return /^[A-Za-z0-9_-]+$/.test(value);
}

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

function nativeText(
  payload: Record<string, unknown>,
  runId: string,
  state: NativeTextState,
): string | null {
  if (payload.runId !== runId) return null;
  const frame = parseNativeFrame(payload.frame);
  if (!frame || frame.native.parentSessionId !== null) return null;
  const body = record(frame.payload);
  if (!body) return null;
  const messageId = frame.native.messageId;

  // Keep this small rule in sync with frontend/components/chat/timeline.ts:569-585
  // and :681. Bare text messages are prompt/memory context; assistant narration
  // belongs to messages that also carry a step/tool/subtask/reasoning frame.
  if (
    messageId &&
    ["part.step", "part.tool", "part.subtask", "part.reasoning"].some((type) =>
      frame.eventType.startsWith(type)
    )
  ) {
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

function terminalStatus(payload: Record<string, unknown>, runId: string): TerminalStatus | null {
  const status = payload.status;
  return payload.runId === runId && TERMINAL_STATUSES.has(status as TerminalStatus)
    ? status as TerminalStatus
    : null;
}

function terminalRunStatus(payload: Record<string, unknown>, runId: string): TerminalStatus | null {
  const run = record(payload.run);
  return run?.id === runId && TERMINAL_STATUSES.has(run.status as TerminalStatus)
    ? run.status as TerminalStatus
    : null;
}

export function createUseAgentAcpAgent(deps: AcpAgentDeps): AgentApp {
  const sessions = new Map<string, Session>();
  const sessionMap = new AcpSessionMap(deps.sessionStateDir ?? acpSessionStateDir(process.env));
  const apiKey = deps.apiKey?.trim() ?? "";
  let runClient = deps.client;
  const events = deps.readEvents ?? readThreadEvents;
  const lifecycle = deps.readLifecycle ?? readRunLifecycle;
  const requireClient = (): AcpRunsClient => {
    if (runClient) return runClient;
    if (!apiKey) {
      throw RequestError.authRequired(undefined, "Set USEAGENT_API_KEY before starting a session");
    }
    runClient = createAgentClient({
      baseUrl: deps.baseUrl,
      fetch: (url, init) => globalThis.fetch(url, init),
      headers: () => ({ Authorization: `Bearer ${apiKey}` }),
    });
    return runClient;
  };
  const app = agent({ name: "useagent" });

  app.onRequest(methods.agent.initialize, ({ params }) => {
    if (params.protocolVersion < PROTOCOL_VERSION) {
      throw RequestError.unsupportedProtocolVersion(params.protocolVersion, [PROTOCOL_VERSION]);
    }
    return {
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: { name: "useagent", version: packageJson.version },
      agentCapabilities: {
        sessionCapabilities: { resume: {} },
        promptCapabilities: { image: false, audio: false, embeddedContext: false },
      },
      authMethods: [],
    };
  });

  app.onRequest(methods.agent.session.new, ({ params }) => {
    rejectMcpServers(params.mcpServers);
    requireClient();
    const id = deps.newSessionId?.() ?? crypto.randomUUID();
    sessions.set(id, { id });
    return { sessionId: id };
  });

  app.onRequest(methods.agent.session.resume, async ({ params }) => {
    rejectMcpServers(params.mcpServers);
    const existing = sessions.get(params.sessionId);
    if (existing?.active) throw RequestError.invalidRequest(undefined, "A prompt is already running in this session");
    if (existing?.resuming) throw RequestError.invalidRequest(undefined, "This session is still being resumed");
    if (!validSessionId(params.sessionId)) throw RequestError.sessionNotFound(params.sessionId);
    const runs = requireClient();
    const session = existing ?? { id: params.sessionId };
    session.resuming = true;
    sessions.set(params.sessionId, session);
    try {
      const threadId = session.threadId ?? await sessionMap.get(params.sessionId) ?? params.sessionId;
      const thread = await runs.getThread(encodeURIComponent(threadId));
      const latest = thread.runs.at(-1);
      if (!latest) throw RequestError.sessionNotFound(params.sessionId);
      session.threadId = threadId;
      session.latestRunId = latest.id;
      return {};
    } catch (error) {
      if (record(error)?.status === 404 || (error instanceof Error && "status" in error && error.status === 404)) {
        throw RequestError.sessionNotFound(params.sessionId);
      }
      throw error;
    } finally {
      session.resuming = false;
      if (!existing && !session.threadId && sessions.get(params.sessionId) === session) sessions.delete(params.sessionId);
    }
  });
  app.onRequest(methods.agent.session.prompt, async ({ params, client: peer }) => {
    const session = sessions.get(params.sessionId);
    if (!session) throw RequestError.sessionNotFound(params.sessionId);
    if (session.resuming) throw RequestError.invalidRequest(undefined, "This session is still being resumed");
    if (session.active) throw RequestError.invalidRequest(undefined, "A prompt is already running in this session");
    const text = promptText(params.prompt);
    const runs = requireClient();
    let cancelAfterDispatch: (() => void) | null = null;
    const cancelledDuringDispatch = Promise.withResolvers<void>();
    const active: ActivePrompt = {
      cancelled: false,
      cancel() {
        if (active.cancelled) return;
        active.cancelled = true;
        cancelledDuringDispatch.resolve();
        cancelAfterDispatch?.();
      },
    };
    session.active = active;
    const input: PromptInput = { prompt: text, idempotencyKey: crypto.randomUUID() };
    const send = () => session.latestRunId ? runs.reply(session.latestRunId, input) : runs.createRun(input);
    const dispatch = send().catch((error: unknown) => {
      // Without a status the response was lost, maybe after the run was made: the same key finds that run.
      const lost = error instanceof AgentClientError && error.status === undefined;
      if (lost && !active.cancelled) return send();
      throw error;
    });
    let outcome:
      | { readonly type: "dispatched"; readonly handle: { runId: string; status: string } }
      | { readonly type: "cancelled" };
    try {
      outcome = await Promise.race([
        dispatch.then((handle) => ({ type: "dispatched" as const, handle })),
        cancelledDuringDispatch.promise.then(() => ({ type: "cancelled" as const })),
      ]);
    } catch (error) {
      if (session.active === active) session.active = undefined;
      if (error instanceof RequestError) throw error;
      throw RequestError.internalError(
        undefined,
        error instanceof Error ? error.message : String(error),
      );
    }
    const recordDispatch = async (handle: { runId: string; status: string }) => {
      const firstDispatch = session.threadId === undefined;
      session.threadId ??= handle.runId;
      session.latestRunId = handle.runId;
      if (firstDispatch) await sessionMap.remember(session.id, session.threadId);
    };
    if (outcome.type === "cancelled") {
      const suffix = session.threadId ? `: ${fleetRunUrl(deps.baseUrl, session.threadId)}` : ".";
      void peer.notify(methods.client.session.update, {
        sessionId: session.id,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: `Stopped following this prompt. A cloud run may still start and can be stopped in the UseAgent web app${suffix}`,
          },
        },
      }).catch(() => {});
      void dispatch.then(async (handle) => {
        await recordDispatch(handle);
        if (session.active === active) session.active = undefined;
      }, () => {
        if (session.active === active) session.active = undefined;
      });
      return { stopReason: "cancelled" };
    }
    const handle = outcome.handle;
    await recordDispatch(handle);

    const webUrl = fleetRunUrl(deps.baseUrl, session.threadId!);
    const cancelNotice = `Stopped following this run. The cloud run keeps going and can be stopped in the web app: ${webUrl}`;
    if (active.cancelled) {
      await peer.notify(methods.client.session.update, {
        sessionId: session.id,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: cancelNotice } },
      }).catch(() => {});
      if (session.active === active) session.active = undefined;
      return { stopReason: "cancelled" };
    }

    const controller = new AbortController();
    const result = Promise.withResolvers<{ stopReason: "end_turn" | "cancelled" }>();
    const textState: NativeTextState = {
      prior: new Map(),
      stepMessages: new Set(),
      t3Anchors: new Map(),
    };
    const toolState = new AcpToolState();
    const seenNotices = new Set<string>();
    let streamedText = false;
    let savedAnswer = "";
    const keepAnswer = (run: Record<string, unknown> | null | undefined) => {
      if (typeof run?.summary === "string") savedAnswer = run.summary;
    };
    let notifications = Promise.resolve();
    let projectedTerminal: TerminalStatus | null = null;
    let snapshotTimer: ReturnType<typeof setTimeout> | null = null;
    let phase: "streaming" | "finalizing" | "settled" = "streaming";
    let lifecycleController: AbortController | null = null;
    let lifecycleTimer: ReturnType<typeof setTimeout> | null = null;
    const clearTimers = () => {
      if (snapshotTimer) clearTimeout(snapshotTimer);
      if (lifecycleTimer) clearTimeout(lifecycleTimer);
      snapshotTimer = lifecycleTimer = null;
    };
    const emitUpdate = (update: SessionUpdate) => {
      if (phase === "settled") return;
      notifications = notifications.then(() => peer.notify(methods.client.session.update, {
        sessionId: session.id,
        update,
      })).catch(() => {});
    };
    const emit = (value: string) => emitUpdate({
      sessionUpdate: "agent_message_chunk", content: { type: "text", text: value },
    });
    const closeTools = (status: "completed" | "failed") => {
      for (const update of toolState.closingUpdates(status)) emitUpdate(update);
    };
    const settleCancelled = () => {
      if (phase === "settled") return;
      phase = "settled";
      controller.abort();
      (lifecycleController as AbortController | null)?.abort();
      clearTimers();
      void notifications.then(() => result.resolve({ stopReason: "cancelled" }));
    };
    const settleFailed = () => {
      if (phase !== "finalizing") return;
      closeTools("failed");
      phase = "settled";
      lifecycleController?.abort();
      clearTimers();
      void notifications.then(() => result.reject(RequestError.internalError(
        { runId: handle.runId }, "UseAgent run failed",
      )));
    };
    const finish = (status: TerminalStatus) => {
      if (phase !== "streaming") return;
      clearTimers();
      controller.abort();
      if (status === "completed") {
        // Not every engine streams its text: then the saved answer is shown.
        if (!streamedText && savedAnswer) emit(savedAnswer);
        closeTools("completed");
        phase = "settled";
        void notifications.then(() => result.resolve({ stopReason: "end_turn" }));
        return;
      }
      phase = "finalizing";
      lifecycleController = new AbortController();
      lifecycleTimer = setTimeout(settleFailed, deps.lifecycleReadTimeoutMs ?? DEFAULT_LIFECYCLE_READ_TIMEOUT_MS);
      lifecycleTimer.unref?.();
      void lifecycle({
        baseUrl: deps.baseUrl, apiKey, runId: handle.runId, signal: lifecycleController.signal,
      }).then((state) => {
        if (phase !== "finalizing") return;
        if (!state.cancelled) return settleFailed();
        closeTools("failed");
        settleCancelled();
      }, settleFailed);
    };
    const projectTerminal = (status: TerminalStatus) => {
      projectedTerminal = status;
      if (snapshotTimer) return;
      snapshotTimer = setTimeout(() => projectedTerminal && finish(projectedTerminal), deps.snapshotSettleMs ?? 5_000);
      snapshotTimer.unref?.();
    };
    // The run goes on, and so do its open tools. The editor marks their rows itself (ACP, "Cancellation").
    cancelAfterDispatch = () => { emit(cancelNotice); settleCancelled(); };

    const onFrame = (event: string, payload: Record<string, unknown>) => {
      if (phase !== "streaming") return;
      if (event === "native") {
        const chunk = nativeText(payload, handle.runId, textState);
        if (chunk) {
          streamedText = true;
          emit(chunk);
        }
        const frame = payload.runId === handle.runId ? parseNativeFrame(payload.frame) : null;
        if (frame) {
          const toolUpdate = toolState.project(frame);
          if (toolUpdate) emitUpdate(toolUpdate);
        }
        if (frame && !seenNotices.has(frame.eventId)) {
          const approval =
            (frame.provider === "t3" && frame.eventType === "approval.requested") ||
            frame.eventType === "gateway.approval.requested";
          if (approval) {
            seenNotices.add(frame.eventId);
            emit(`Approval required. Approve it in the UseAgent web app: ${webUrl}`);
          } else if (frame.eventType === "question.asked") {
            seenNotices.add(frame.eventId);
            emit(`The agent asked a question. Answer it in the UseAgent web app: ${webUrl}`);
          }
        }
      } else if (event === "snapshot" && Array.isArray(payload.runs)) {
        const row = payload.runs.map(record).find((candidate) => candidate?.id === handle.runId);
        const status = row?.status;
        keepAnswer(row);
        if (TERMINAL_STATUSES.has(status as TerminalStatus)) {
          projectTerminal(status as TerminalStatus);
        }
      } else if (event === "run") {
        const status = terminalRunStatus(payload, handle.runId);
        if (status) {
          keepAnswer(record(payload.run));
          projectTerminal(status);
        }
      } else if (event === "canonical-complete") {
        const complete = record(payload.complete);
        if (complete?.runId === handle.runId && projectedTerminal) finish(projectedTerminal);
      } else if (event === "done") {
        const status = terminalStatus(payload, handle.runId);
        if (status) projectTerminal(status);
      }
    };

    const reconnectDelays = deps.reconnectDelaysMs ?? DEFAULT_RECONNECT_DELAYS_MS;
    const seenProgress = new Set<string>();
    void (async () => {
      let attempt = 0;
      while (attempt <= reconnectDelays.length) {
        if (phase !== "streaming" || controller.signal.aborted) return;
        if (attempt > 0) await waitForReconnect(reconnectDelays[attempt - 1]!, controller.signal);
        if (phase !== "streaming" || controller.signal.aborted) return;
        let deliveredNewProgress = false;
        try {
          await events({
            baseUrl: deps.baseUrl,
            apiKey,
            threadId: session.threadId!,
            runId: handle.runId,
            signal: controller.signal,
            onFrame(event, payload) {
              const identity = runProgressIdentity(event, payload, handle.runId);
              if (identity && !seenProgress.has(identity)) {
                seenProgress.add(identity);
                deliveredNewProgress = true;
              }
              onFrame(event, payload);
            },
          });
        } catch (error) {
          // A dropped SSE and a clean early EOF use the same bounded reconnect path.
          if (error instanceof AgentClientError && REFUSED_STATUSES.has(error.status)) break;
        }
        if (phase === "streaming") {
          // The next connection says again whether the run ended, and replays a text cut off here.
          clearTimers();
          projectedTerminal = null;
        }
        attempt = deliveredNewProgress ? 1 : attempt + 1;
      }
      if (phase === "streaming" && !controller.signal.aborted) {
        closeTools("failed");
        phase = "settled";
        void notifications.then(() => result.reject(RequestError.internalError(
          { runId: handle.runId },
          `Lost the event stream. The cloud run may still be going in the UseAgent web app: ${webUrl}`,
        )));
      }
    })();

    if (TERMINAL_STATUSES.has(handle.status as TerminalStatus)) finish(handle.status as TerminalStatus);

    try {
      return await result.promise;
    } finally {
      controller.abort();
      (lifecycleController as AbortController | null)?.abort();
      clearTimers();
      if (session.active === active) session.active = undefined;
    }
  });

  app.onNotification(methods.agent.session.cancel, ({ params }) => {
    sessions.get(params.sessionId)?.active?.cancel();
  });
  return app;
}

export function acpAgentFromEnv(env: Record<string, string | undefined>): AgentApp {
  return createUseAgentAcpAgent({
    baseUrl: resolveBaseUrl(env),
    apiKey: env.USEAGENT_API_KEY,
    sessionStateDir: acpSessionStateDir(env),
  });
}

export function stdioAcpStream(): Stream {
  return ndJsonStream(
    Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
    Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
  );
}

export async function runAcpServer(app: AgentApp, stream: Stream = stdioAcpStream()): Promise<void> {
  await app.connect(stream).closed;
}
