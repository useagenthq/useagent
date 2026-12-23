import type { RunBlockKind, RunStatusSink } from "./herdr";

export type RexState = "idle" | "working" | "blocked" | "done" | "error";

export interface RexTerminalStream {
  readonly isTTY?: boolean;
  write(value: string): unknown;
  on?(event: "error", listener: () => void): unknown;
}

export interface RexReporterIO {
  readonly stderr: RexTerminalStream;
  readonly stdout: RexTerminalStream;
}

export interface RexSignalDeps {
  onSigint(listener: () => void): () => void;
  reraiseSigint(): void;
}

export interface RexRunStatusSink extends RunStatusSink {
  interrupted(): void;
}

const defaultSignalDeps: RexSignalDeps = {
  onSigint(listener) {
    process.on("SIGINT", listener);
    return () => process.off("SIGINT", listener);
  },
  reraiseSigint: () => process.kill(process.pid, "SIGINT"),
};

const MAX_MESSAGE_BYTES = 512;

function oneLineMessage(value: string): string {
  const clean = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
  const bytes = new TextEncoder().encode(clean);
  if (bytes.length <= MAX_MESSAGE_BYTES) return clean;
  let end = MAX_MESSAGE_BYTES;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return new TextDecoder().decode(bytes.slice(0, end));
}

export function rexSequence(state: RexState, message: string, kind?: Exclude<RunBlockKind, null>): string {
  const msg = Buffer.from(oneLineMessage(message), "utf8").toString("base64");
  const blocked = state === "blocked" && kind ? `:kind=${kind}` : "";
  return `\u001b]7501;state=${state}${blocked}:app=useagent:msg=${msg}\u001b\\`;
}

export function createRexReporter(
  env: Record<string, string | undefined>,
  io: RexReporterIO,
) {
  if (!env.REX_BLOCK?.trim()) return null;
  const stream = io.stderr.isTTY ? io.stderr : io.stdout.isTTY ? io.stdout : null;
  if (!stream) return null;
  let last = "";
  let closed = false;
  // A terminal that went away fails a write only later, as an error event; without a listener it ends the CLI.
  stream.on?.("error", () => {
    closed = true;
  });
  return {
    report(state: RexState, message: string, kind?: Exclude<RunBlockKind, null>) {
      const sequence = rexSequence(state, message, kind);
      if (closed || sequence === last) return;
      try {
        stream.write(sequence);
        last = sequence;
      } catch {
        // Status reporting must never affect the run.
      }
    },
  };
}

export function createRexRunStatusSink(
  env: Record<string, string | undefined>,
  io: RexReporterIO,
  signalDeps: RexSignalDeps = defaultSignalDeps,
): RexRunStatusSink | null {
  const reporter = createRexReporter(env, io);
  if (!reporter) return null;
  let active = false;
  let removeSignalListener: (() => void) | null = null;
  const stopListening = () => {
    removeSignalListener?.();
    removeSignalListener = null;
  };
  const interrupted = () => {
    if (!active) return;
    active = false;
    stopListening();
    reporter.report("idle", "Stopped following run");
  };
  const reportBlock = (kind: RunBlockKind) => {
    if (kind === "permission") reporter.report("blocked", "Approval required", kind);
    else if (kind === "question") reporter.report("blocked", "Answer required", kind);
    else reporter.report("working", "Run is working");
  };
  return {
    started() {
      if (!active) {
        active = true;
        removeSignalListener = signalDeps.onSigint(() => {
          interrupted();
          signalDeps.reraiseSigint();
        });
      }
      reporter.report("working", "Run is working");
    },
    changed: reportBlock,
    interrupted,
    async finished(status) {
      active = false;
      stopListening();
      if (status === "completed") reporter.report("done", "Run completed");
      else if (status === "failed") reporter.report("error", "Run failed");
      else reporter.report("idle", "Stopped following run");
    },
  };
}
