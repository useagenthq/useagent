import { describe, expect, test } from "bun:test";
import { runCommand } from "../src/commands";
import { createHerdrRunStatusSink, createRunStatusIntegration, type HerdrReporterDeps } from "../src/herdr";
import {
  createRexReporter,
  createRexRunStatusSink,
  rexSequence,
  type RexReporterIO,
  type RexSignalDeps,
} from "../src/rex";
import { fakeClient } from "./fake-client";

function terminal(stderrTTY = true, stdoutTTY = false) {
  const stderr: string[] = [];
  const stdout: string[] = [];
  const waiters: Array<{ count: number; resolve: () => void }> = [];
  const io: RexReporterIO = {
    stderr: {
      isTTY: stderrTTY,
      write: (value) => {
        stderr.push(value);
        for (const waiter of waiters.filter((entry) => stderr.length >= entry.count)) waiter.resolve();
      },
    },
    stdout: { isTTY: stdoutTTY, write: (value) => stdout.push(value) },
  };
  const stderrReports = (count: number) =>
    stderr.length >= count
      ? Promise.resolve()
      : new Promise<void>((resolve) => waiters.push({ count, resolve }));
  return { io, stderr, stdout, stderrReports };
}

const activeEnv = { REX_BLOCK: "block-1", REX_SERVER: "unix:///tmp/rex.sock" };

function signals() {
  let listener: (() => void) | null = null;
  let lastListener: (() => void) | null = null;
  let registered = 0;
  let removed = 0;
  let reraised = 0;
  const deps: RexSignalDeps = {
    onSigint(next) {
      listener = next;
      lastListener = next;
      registered++;
      return () => {
        if (listener === next) listener = null;
        removed++;
      };
    },
    reraiseSigint() {
      reraised++;
    },
  };
  return {
    deps,
    interrupt: () => listener?.(),
    invokeLast: () => lastListener?.(),
    counts: () => ({ registered, removed, reraised }),
  };
}

function decodeMessage(sequence: string): string {
  const encoded = /:msg=([^:\u001b]*)/.exec(sequence)?.[1];
  if (encoded === undefined) throw new Error("missing Rex message");
  return Buffer.from(encoded, "base64").toString("utf8");
}

describe("Rex reporter", () => {
  test("writes exact OSC 7501 bytes with app, kind, and standard base64 messages", () => {
    const cases = [
      ["working", "Run is working", undefined, "state=working:app=useagent:msg=UnVuIGlzIHdvcmtpbmc="],
      ["blocked", "Approval required", "permission", "state=blocked:kind=permission:app=useagent:msg=QXBwcm92YWwgcmVxdWlyZWQ="],
      ["blocked", "Answer required", "question", "state=blocked:kind=question:app=useagent:msg=QW5zd2VyIHJlcXVpcmVk"],
      ["done", "Run completed", undefined, "state=done:app=useagent:msg=UnVuIGNvbXBsZXRlZA=="],
      ["error", "Run failed", undefined, "state=error:app=useagent:msg=UnVuIGZhaWxlZA=="],
      ["idle", "Stopped following run", undefined, "state=idle:app=useagent:msg=U3RvcHBlZCBmb2xsb3dpbmcgcnVu"],
    ] as const;
    for (const [state, message, kind, body] of cases) {
      const sequence = rexSequence(state, message, kind);
      expect(sequence).toBe(`\u001b]7501;${body}\u001b\\`);
      expect(decodeMessage(sequence)).toBe(message);
    }
  });

  test("adds kind only to blocked reports", () => {
    for (const state of ["idle", "working", "done", "error"] as const) {
      expect(rexSequence(state, "x", "permission")).not.toContain("kind=");
    }
    expect(rexSequence("blocked", "x")).not.toContain("kind=");
  });

  test("removes control characters and caps long UTF-8 messages", () => {
    const odd = decodeMessage(rexSequence("working", "odd :;=[]/+? 😀\nnext"));
    expect(odd).toBe("odd :;=[]/+? 😀 next");
    const decoded = decodeMessage(rexSequence("error", "bad\n\t\u0000\u0085text 😀".repeat(200)));
    expect(decoded).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    expect(new TextEncoder().encode(decoded).length).toBeLessThanOrEqual(512);
    expect(decoded.endsWith("�")).toBe(false);
    expect(rexSequence("error", decoded).length).toBeLessThan(4096);
  });

  test("requires a non-empty block and a TTY, preferring stderr", () => {
    for (const env of [{}, { REX_BLOCK: "" }, { REX_BLOCK: "   " }]) {
      const output = terminal();
      expect(createRexReporter(env, output.io)).toBeNull();
      expect([...output.stderr, ...output.stdout]).toEqual([]);
    }
    const detached = terminal(false, false);
    expect(createRexReporter(activeEnv, detached.io)).toBeNull();
    expect([...detached.stderr, ...detached.stdout]).toEqual([]);

    const both = terminal(true, true);
    createRexReporter(activeEnv, both.io)!.report("working", "Run is working");
    expect(both.stderr).toHaveLength(1);
    expect(both.stdout).toEqual([]);

    const stdoutOnly = terminal(false, true);
    createRexReporter(activeEnv, stdoutOnly.io)!.report("working", "Run is working");
    expect(stdoutOnly.stderr).toEqual([]);
    expect(stdoutOnly.stdout).toHaveLength(1);
  });

  test("deduplicates reports and ignores writer failures", () => {
    const writes: string[] = [];
    let fail = true;
    const reporter = createRexReporter(activeEnv, {
      stderr: {
        isTTY: true,
        write(value) {
          if (fail) {
            fail = false;
            throw new Error("closed terminal");
          }
          writes.push(value);
        },
      },
      stdout: { isTTY: false, write() {} },
    })!;
    expect(() => reporter.report("working", "Run is working")).not.toThrow();
    reporter.report("working", "Run is working");
    reporter.report("working", "Run is working");
    expect(writes).toHaveLength(1);
  });
});

function native(eventType: string, payload: object, seq: number): string {
  return `event: native\ndata: ${JSON.stringify({
    threadId: "run_x",
    runId: "run_x",
    frame: {
      schemaVersion: 1,
      eventId: `${eventType}:${seq}`,
      seq,
      provider: "t3",
      eventType,
      native: {
        sessionId: "session-1",
        parentSessionId: null,
        messageId: null,
        partId: null,
        callId: null,
      },
      payload,
    },
  })}\n\n`;
}

describe("watched runs in Rex", () => {
  test("maps sink changes to permission, question, and working reports", () => {
    const output = terminal();
    const signal = signals();
    const sink = createRexRunStatusSink(activeEnv, output.io, signal.deps)!;
    sink.changed("question");
    sink.changed("permission");
    sink.changed(null);
    expect(output.stderr.map((sequence) => /state=([^:]+)/.exec(sequence)?.[1])).toEqual([
      "blocked",
      "blocked",
      "working",
    ]);
    expect(output.stderr[0]).toContain("state=blocked:kind=question:");
    expect(output.stderr[1]).toContain("state=blocked:kind=permission:");
  });

  test("SIGINT while working or blocked reports idle and reraises", () => {
    for (const blocked of [false, true]) {
      const output = terminal();
      const signal = signals();
      const sink = createRexRunStatusSink(activeEnv, output.io, signal.deps)!;
      sink.started();
      if (blocked) sink.changed("question");
      signal.interrupt();
      expect(output.stderr.at(-1)).toContain("state=idle:");
      expect(decodeMessage(output.stderr.at(-1)!)).toBe("Stopped following run");
      expect(signal.counts()).toEqual({ registered: 1, removed: 1, reraised: 1 });
    }
  });

  test("finished runs remove SIGINT handling and cannot be overwritten", async () => {
    for (const status of ["completed", "failed"] as const) {
      const output = terminal();
      const signal = signals();
      const sink = createRexRunStatusSink(activeEnv, output.io, signal.deps)!;
      sink.started();
      await sink.finished(status);
      const reports = output.stderr.length;
      signal.invokeLast();
      sink.interrupted();
      expect(output.stderr).toHaveLength(reports);
      expect(output.stderr.at(-1)).toContain(`state=${status === "completed" ? "done" : "error"}:`);
      expect(signal.counts()).toEqual({ registered: 1, removed: 1, reraised: 1 });
    }
  });

  test("does not register SIGINT handling when Rex is inactive", () => {
    for (const [env, output] of [
      [{}, terminal()],
      [activeEnv, terminal(false, false)],
    ] as const) {
      const signal = signals();
      expect(createRexRunStatusSink(env, output.io, signal.deps)).toBeNull();
      expect(signal.counts()).toEqual({ registered: 0, removed: 0, reraised: 0 });
    }
  });

  test("empty status integration does not connect to the event stream", () => {
    let fetches = 0;
    const integration = createRunStatusIntegration(
      [],
      { baseUrl: "https://fleet.test", apiKey: "key" },
      { fetch: async () => { fetches++; return new Response(""); } },
    );
    expect(integration).toBeNull();
    expect(fetches).toBe(0);
  });

  test("a full run with one approval reports working, blocked, working, done", async () => {
    const output = terminal();
    const sink = createRexRunStatusSink(activeEnv, output.io)!;
    const frames = [
      native("approval.requested", { id: "a", sessionID: "session-1", requestKind: "command" }, 1),
      native("approval.responded", { requestId: "a", decision: "accept" }, 2),
    ];
    let streamRequests = 0;
    const fetch = async (): Promise<Response> => {
      streamRequests++;
      return new Response(new ReadableStream<Uint8Array>({
        async pull(controller) {
          await new Promise((resolve) => setTimeout(resolve, 2));
          const frame = frames.shift();
          if (frame) controller.enqueue(new TextEncoder().encode(frame));
          else controller.close();
        },
      }));
    };
    const integration = createRunStatusIntegration(
      [
        createHerdrRunStatusSink(
          { HERDR_ENV: "1", HERDR_BIN_PATH: "/bin/herdr", HERDR_PANE_ID: "w1:p1" },
          {
            spawn: (_argv, capture) => capture
              ? {
                  exited: Promise.resolve(0),
                  stdout: Promise.resolve(JSON.stringify({ result: { pane: {} } })),
                  kill() {},
                }
              : { exited: Promise.resolve(0), kill() {} },
            nowNs: () => 100n,
            setTimeout: (fn, ms) => setTimeout(fn, ms),
            clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
          } satisfies HerdrReporterDeps,
        )!,
        sink,
      ],
      { baseUrl: "https://fleet.test", apiKey: "key" },
      { fetch },
    );
    const client = fakeClient({
      awaitSettled: async (runId) => {
        // Settle only after the stream's approval and its response were reported.
        await output.stderrReports(3);
        return { runId, status: "completed", run: null, answer: "done", url: "u" };
      },
    });
    const io = { out() {}, err() {}, readFile: async () => "", writeFile: async () => {} };
    expect(await runCommand(client, { prompt: "hi", repos: [], watch: true }, io, integration)).toBe(0);
    expect(streamRequests).toBe(1);
    expect(output.stderr.map((sequence) => /state=([^:]+)/.exec(sequence)?.[1])).toEqual([
      "working",
      "blocked",
      "working",
      "done",
    ]);
    expect(output.stderr[1]).toContain(":kind=permission:");
  });

  test("failed runs report error, while timeout and lost contact report idle", async () => {
    for (const [status, expected] of [
      ["failed", "error"],
      ["timeout", "idle"],
      ["lost-contact", "idle"],
    ] as const) {
      const output = terminal();
      const sink = createRexRunStatusSink(activeEnv, output.io)!;
      sink.started();
      await sink.finished(status);
      expect(output.stderr.at(-1)).toContain(`state=${expected}`);
    }
  });

  test("very long run ids stay out of bounded reports", async () => {
    const output = terminal();
    const sink = createRexRunStatusSink(activeEnv, output.io)!;
    let requested = "";
    const integration = createRunStatusIntegration(
      [sink],
      { baseUrl: "https://fleet.test", apiKey: "key" },
      {
        fetch: async (input) => {
          requested = input;
          return new Response("");
        },
      },
    )!;
    const runId = "run_" + "x".repeat(10_000);
    integration.started(runId);
    await integration.finished("timeout");
    expect(requested).toBe(`https://fleet.test/api/runs/${runId}/thread-events`);
    expect(output.stderr.every((sequence) => sequence.length < 4096 && !sequence.includes(runId))).toBe(true);
  });
});

test("a terminal that closes during the run does not end the CLI", async () => {
  // Closing the terminal sends SIGHUP: the child reports into the dead terminal then, and lives on to exit 0.
  const child = `
    import { createRexReporter } from ${JSON.stringify(new URL("../src/rex.ts", import.meta.url).href)};
    const reporter = createRexReporter({ REX_BLOCK: "block-1" }, { stderr: { isTTY: false, write() {} }, stdout: process.stdout });
    process.on("SIGHUP", () => {
      reporter.report("blocked", "Answer required", "question");
      setTimeout(() => process.exit(0), 200);
    });
    setInterval(() => {}, 1000);
    reporter.report("working", "Run is working");
  `;
  const reported = Promise.withResolvers<void>();
  const proc = Bun.spawn([process.execPath, "-e", child], {
    terminal: {
      data: (_terminal, data) => {
        if (new TextDecoder().decode(data).includes("state=working")) reported.resolve();
      },
    },
  });
  await reported.promise;
  proc.terminal!.close();
  expect(await proc.exited).toBe(0);
});
