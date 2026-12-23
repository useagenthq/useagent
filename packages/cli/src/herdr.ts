// Shows a watched run in the Herdr pane the CLI runs in, through Herdr's own `pane`
// commands. Blocked comes from the thread stream's NATIVE frames: the canonical ones are
// published only after a run settles, too late to say it waits for an answer. Nothing here
// may slow, break or print over the run, so every command is bounded and failures are dropped.

import { parseNativeFrame, type NativeFrame } from "@useagent/agent-client/wire";
import { createAgentClient } from "@useagent/agent-client/api";
import type { EventSourceLike, TimerHost } from "@useagent/agent-client/connection";

export type HerdrState = "working" | "blocked" | "idle";
export type RunBlockKind = "permission" | "question" | null;

export interface RunBlockState {
  readonly runId: string;
  readonly frames: ReadonlyMap<string, NativeFrame>;
}

export function initialRunBlockState(runId: string): RunBlockState {
  return { runId, frames: new Map() };
}

export function applyRunBlockFrame(state: RunBlockState, payload: Record<string, unknown>): RunBlockState {
  if (payload.runId !== state.runId) return state;
  const frame = parseNativeFrame(payload.frame);
  if (!frame) return state;
  const isQuestion = ["question.asked", "question.replied", "question.rejected"].includes(frame.eventType);
  const isApproval = ["approval.requested", "approval.responded", "approval.resolved"].includes(
    frame.eventType,
  );
  if (!(
    (frame.provider === "t3" && (isApproval || isQuestion)) ||
    (frame.provider === "opencode" && isQuestion)
  ))
    return state;
  const prior = state.frames.get(frame.eventId);
  if (prior && prior.seq >= frame.seq) return state;
  const frames = new Map(state.frames);
  frames.set(frame.eventId, frame);
  return { runId: state.runId, frames };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function runBlockKindForRun(state: RunBlockState): RunBlockKind {
  const approvals = new Set<string>();
  const questions = new Set<string>();
  for (const frame of [...state.frames.values()].sort((a, b) => a.seq - b.seq)) {
    const payload = asRecord(frame.payload);
    if (!payload) continue;
    if (frame.provider === "t3") {
      if (frame.eventType === "approval.requested") {
        if (
          payload.answered_by !== "safe-operations" &&
          typeof payload.id === "string" &&
          typeof payload.sessionID === "string"
        )
          approvals.add(payload.id);
      } else if (frame.eventType === "approval.responded" || frame.eventType === "approval.resolved") {
        if (typeof payload.requestId === "string") approvals.delete(payload.requestId);
      }
    }
    if (frame.provider === "t3" || frame.provider === "opencode") {
      if (frame.eventType === "question.asked" && typeof payload.id === "string") questions.add(payload.id);
      else if (
        (frame.eventType === "question.replied" || frame.eventType === "question.rejected") &&
        typeof payload.requestID === "string"
      )
        questions.delete(payload.requestID);
    }
  }
  return approvals.size > 0 ? "permission" : questions.size > 0 ? "question" : null;
}

export function herdrStateForRun(state: RunBlockState): HerdrState {
  return runBlockKindForRun(state) === null ? "working" : "blocked";
}

interface SpawnedCommand {
  readonly exited: Promise<number>;
  readonly stdout?: Promise<string>;
  kill(): void;
}

export interface HerdrReporterDeps {
  readonly spawn: (argv: readonly string[], captureOutput: boolean) => SpawnedCommand;
  readonly nowNs: () => bigint;
  readonly setTimeout: (fn: () => void, ms: number) => unknown;
  readonly clearTimeout: (timer: unknown) => void;
  readonly timeoutMs?: number;
}

const defaultReporterDeps: HerdrReporterDeps = {
  spawn: (argv, captureOutput) => {
    const child = Bun.spawn([...argv], {
      stdin: "ignore",
      stdout: captureOutput ? "pipe" : "ignore",
      stderr: "ignore",
    });
    return {
      exited: child.exited,
      ...(captureOutput ? { stdout: new Response(child.stdout).text() } : {}),
      kill: () => child.kill(),
    };
  },
  nowNs: () => BigInt(Math.floor((performance.timeOrigin + performance.now()) * 1_000_000)),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
};

export function createHerdrReporter(
  env: Record<string, string | undefined>,
  deps: HerdrReporterDeps = defaultReporterDeps,
) {
  if (env.HERDR_ENV !== "1" || !env.HERDR_BIN_PATH || !env.HERDR_PANE_ID) return null;
  const bin = env.HERDR_BIN_PATH;
  const pane = env.HERDR_PANE_ID;
  const source = "useagent:cli";
  const prefix = [bin, "pane"];
  const agent = ["--source", source, "--agent", "useagent"];
  let sequence = deps.nowNs();
  type Update = { state: HerdrState | null; failed: boolean };
  let pending: Update | null = null;
  let last = "";
  let sending = false;
  let waiters: Array<() => void> = [];

  const run = async (argv: readonly string[], captureOutput = false): Promise<string | null> => {
    let child: SpawnedCommand;
    try {
      child = deps.spawn(argv, captureOutput);
    } catch {
      return null;
    }
    return new Promise<string | null>((resolve) => {
      let done = false;
      const finish = (value: string | null) => {
        if (done) return;
        done = true;
        deps.clearTimeout(timer);
        resolve(value);
      };
      const timer = deps.setTimeout(() => {
        try {
          child.kill();
        } catch {
          /* ignore */
        }
        finish(null);
      }, deps.timeoutMs ?? 1000);
      void Promise.all([child.exited, child.stdout ?? Promise.resolve("")]).then(
        ([code, stdout]) => finish(code === 0 ? stdout : null),
        () => finish(null),
      );
    });
  };

  const ownsPane = async () => {
    const output = await run([...prefix, "get", pane], true);
    if (output === null) return false;
    try {
      const result = asRecord(JSON.parse(output)?.result);
      const info = asRecord(result?.pane);
      return info !== null && (info.agent === undefined || info.agent === null || info.agent === "useagent");
    } catch {
      return false;
    }
  };

  const nextSeq = () => (sequence = sequence + 1n > deps.nowNs() ? sequence + 1n : deps.nowNs()).toString();
  const reportArgv = (state: HerdrState) => [
    ...prefix,
    "report-agent",
    pane,
    ...agent,
    "--state",
    state,
    "--seq",
    nextSeq(),
  ];
  const metadataArgv = (failed: boolean) => [
    ...prefix,
    "report-metadata",
    pane,
    ...agent,
    "--applies-to-source",
    source,
    ...(failed
      ? ["--state-label", "idle=failed", "--state-label", "done=failed", "--ttl-ms", "60000"]
      : ["--clear-state-labels"]),
    "--seq",
    nextSeq(),
  ];
  const releaseArgv = () => [...prefix, "release-agent", pane, ...agent, "--seq", nextSeq()];

  type SendResult = "sent" | "failed" | "skipped";
  const command = async (argv: readonly string[]): Promise<SendResult> => {
    if (!(await ownsPane())) return "skipped";
    return (await run(argv)) === null ? "failed" : "sent";
  };
  const send = async (update: Update): Promise<SendResult> => {
    if (update.state === null) return command(releaseArgv());
    if (update.failed) {
      const result = await command(metadataArgv(true));
      if (result !== "sent") return result;
    }
    const result = await command(reportArgv(update.state));
    if (result !== "sent") return result;
    return update.state === "working" && !update.failed ? command(metadataArgv(false)) : "sent";
  };

  const drain = async () => {
    while (pending) {
      const update = pending;
      pending = null;
      const key = `${update.state}\0${update.failed}`;
      if (key === last) continue;
      let latest = update;
      let result = await send(latest);
      if (result === "failed") {
        latest = pending ?? latest;
        pending = null;
        result = await send(latest);
      }
      if (result === "sent") last = `${latest.state}\0${latest.failed}`;
    }
    sending = false;
    if (pending) {
      startDrain();
      return;
    }
    const settled = waiters;
    waiters = [];
    for (const resolve of settled) resolve();
  };
  function startDrain() {
    if (!sending) {
      sending = true;
      void drain();
    }
  }
  const enqueue = (update: Update) => {
    pending = update;
    startDrain();
  };
  const awaitIdle = (): Promise<void> => {
    if (!sending && !pending) return Promise.resolve();
    return new Promise((resolve) => waiters.push(resolve));
  };

  return {
    report: (state: HerdrState) => enqueue({ state, failed: false }),
    async finish(state: HerdrState, failed = false) {
      enqueue({ state, failed });
      await awaitIdle();
    },
    async release() {
      enqueue({ state: null, failed: false });
      await awaitIdle();
    },
  };
}

export interface RunEventWatcher {
  stop(): void;
}
export interface RunEventWatcherDeps {
  readonly fetch?: (input: string, init?: RequestInit) => Promise<Response>;
}

export async function readEventStream(
  body: ReadableStream<Uint8Array>,
  onFrame: (event: string, data: string) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let event = "message";
  let data: string[] = [];
  const line = (value: string): void => {
    if (!value) {
      if (data.length > 0) onFrame(event, data.join("\n"));
      event = "message";
      data = [];
      return;
    }
    if (value.startsWith(":")) return;
    const colon = value.indexOf(":");
    const field = colon < 0 ? value : value.slice(0, colon);
    let fieldValue = colon < 0 ? "" : value.slice(colon + 1);
    if (fieldValue.startsWith(" ")) fieldValue = fieldValue.slice(1);
    if (field === "event") event = fieldValue;
    if (field === "data") data.push(fieldValue);
  };
  for (;;) {
    const chunk = await reader.read();
    buffer += decoder.decode(chunk.value, { stream: !chunk.done });
    let start = 0;
    for (let i = 0; i < buffer.length; i++) {
      if (buffer[i] !== "\r" && buffer[i] !== "\n") continue;
      if (buffer[i] === "\r" && i + 1 === buffer.length && !chunk.done) break;
      line(buffer.slice(start, i));
      if (buffer[i] === "\r" && buffer[i + 1] === "\n") i++;
      start = i + 1;
    }
    buffer = buffer.slice(start);
    if (chunk.done) return;
  }
}

export function watchRunEvents(
  runId: string,
  config: { baseUrl: string; apiKey: string },
  onFrame: (payload: Record<string, unknown>) => void,
  deps: RunEventWatcherDeps = {},
): RunEventWatcher {
  const fetcher = deps.fetch ?? globalThis.fetch;
  const timers: TimerHost = {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (timer) => clearInterval(timer as ReturnType<typeof setInterval>),
  };
  const createEventSource = (url: string): EventSourceLike => {
    const controller = new AbortController();
    const listeners = new Map<string, Array<(event: { data: string }) => void>>();
    let closed = false;
    const source: EventSourceLike = {
      onopen: null,
      onerror: null,
      addEventListener(type, listener) {
        const entries = listeners.get(type) ?? [];
        entries.push(listener);
        listeners.set(type, entries);
      },
      close() {
        closed = true;
        controller.abort();
      },
    };
    void (async () => {
      try {
        const response = await fetcher(url, {
          headers: { Accept: "text/event-stream", Authorization: `Bearer ${config.apiKey}` },
          signal: controller.signal,
        });
        if (!response.ok || !response.body) throw new Error("thread event stream unavailable");
        source.onopen?.();
        await readEventStream(response.body, (type, data) => {
          for (const listener of listeners.get(type) ?? []) listener({ data });
        });
        if (!closed) source.onerror?.();
      } catch {
        if (!closed) source.onerror?.();
      }
    })();
    return source;
  };
  const client = createAgentClient({ baseUrl: config.baseUrl, fetch: (url, init) => globalThis.fetch(url, init) });
  const connection = client.connectThread(
    runId,
    (frame) => {
      if (frame.kind === "raw" && frame.type === "native") onFrame(frame.payload);
    },
    { createEventSource, timers, poll: () => {} },
  );
  connection.start();
  return { stop: () => connection.stop() };
}

export interface HerdrRunIntegration {
  started(runId: string): void;
  finished(status: "completed" | "failed" | "timeout" | "lost-contact"): Promise<void>;
}

export interface RunStatusSink {
  started(): void;
  changed(kind: RunBlockKind): void;
  finished(status: "completed" | "failed" | "timeout" | "lost-contact"): Promise<void>;
}

export function createRunStatusIntegration(
  sinks: readonly RunStatusSink[],
  config: { baseUrl: string; apiKey: string },
  watcherDeps: RunEventWatcherDeps = {},
): HerdrRunIntegration | null {
  if (sinks.length === 0) return null;
  let watcher: RunEventWatcher | null = null;
  let blockState: RunBlockState | null = null;
  let visible: RunBlockKind = null;
  return {
    started(runId) {
      for (const sink of sinks) sink.started();
      blockState = initialRunBlockState(runId);
      visible = null;
      watcher = watchRunEvents(
        runId,
        config,
        (frame) => {
          const nextState = applyRunBlockFrame(blockState!, frame);
          if (nextState === blockState) return;
          blockState = nextState;
          const next = runBlockKindForRun(blockState);
          if (next === visible) return;
          visible = next;
          for (const sink of sinks) sink.changed(next);
        },
        watcherDeps,
      );
    },
    async finished(status) {
      watcher?.stop();
      await Promise.all(sinks.map((sink) => sink.finished(status)));
    },
  };
}

export function createHerdrRunStatusSink(
  env: Record<string, string | undefined>,
  deps: HerdrReporterDeps = defaultReporterDeps,
): RunStatusSink | null {
  const reporter = createHerdrReporter(env, deps);
  if (!reporter) return null;
  let state: HerdrState = "working";
  return {
    started() {
      state = "working";
      reporter.report(state);
    },
    changed(kind) {
      // Herdr has one blocked state: a wait that only changes its kind is no news to it.
      const next = kind === null ? "working" : "blocked";
      if (next === state) return;
      state = next;
      reporter.report(state);
    },
    async finished(status) {
      if (status === "timeout" || status === "lost-contact") await reporter.release();
      else await reporter.finish("idle", status === "failed");
    },
  };
}

export function createHerdrRunIntegration(
  env: Record<string, string | undefined>,
  config: { baseUrl: string; apiKey: string },
  deps: HerdrReporterDeps = defaultReporterDeps,
  watcherDeps: RunEventWatcherDeps = {},
): HerdrRunIntegration | null {
  const sink = createHerdrRunStatusSink(env, deps);
  return sink ? createRunStatusIntegration([sink], config, watcherDeps) : null;
}
