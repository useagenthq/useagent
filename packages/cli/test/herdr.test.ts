import { describe, expect, test } from "bun:test";
import {
  applyRunBlockFrame,
  createHerdrReporter,
  createHerdrRunIntegration,
  createHerdrRunStatusSink,
  herdrStateForRun,
  initialRunBlockState,
  readEventStream,
  runBlockKindForRun,
  type HerdrReporterDeps,
} from "../src/herdr";

function native(
  runId: string,
  seq: number,
  eventType: string,
  payload: unknown,
  provider = "t3",
  eventId = `event-${seq}`,
): Record<string, unknown> {
  return {
    threadId: runId,
    runId,
    frame: {
      schemaVersion: 1,
      eventId,
      seq,
      provider,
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
  };
}

const approval = (runId: string, seq: number, id: string) =>
  native(runId, seq, "approval.requested", { id, sessionID: "session-1", requestKind: "command" });
const approvalResponse = (runId: string, seq: number, id: string) =>
  native(runId, seq, "approval.responded", { requestId: id, decision: "accept" });
const question = (runId: string, seq: number, id: string) =>
  native(runId, seq, "question.asked", { id }, "opencode");
const questionResolution = (runId: string, seq: number, id: string, rejected = false) =>
  native(runId, seq, rejected ? "question.rejected" : "question.replied", { requestID: id }, "opencode");

describe("Herdr run state mapping", () => {
  test("tracks native approvals with the frontend ids and response events", () => {
    let state = initialRunBlockState("run-1");
    expect(herdrStateForRun(state)).toBe("working");
    state = applyRunBlockFrame(state, approval("run-1", 1, "a"));
    expect(herdrStateForRun(state)).toBe("blocked");
    state = applyRunBlockFrame(state, approvalResponse("run-1", 2, "a"));
    expect(herdrStateForRun(state)).toBe("working");
  });

  test("a question with only a string id waits through replies and rejections", () => {
    let state = applyRunBlockFrame(initialRunBlockState("run-1"), question("run-1", 1, "q"));
    expect(herdrStateForRun(state)).toBe("blocked");
    expect(runBlockKindForRun(state)).toBe("question");
    state = applyRunBlockFrame(state, questionResolution("run-1", 2, "q", true));
    expect(herdrStateForRun(state)).toBe("working");
  });

  test("stays blocked for overlapping requests until both resolve", () => {
    let state = initialRunBlockState("run-1");
    for (const frame of [approval("run-1", 1, "a"), question("run-1", 2, "q")]) {
      state = applyRunBlockFrame(state, frame);
    }
    expect(runBlockKindForRun(state)).toBe("permission");
    state = applyRunBlockFrame(state, questionResolution("run-1", 3, "q"));
    expect(herdrStateForRun(state)).toBe("blocked");
    state = applyRunBlockFrame(state, approvalResponse("run-1", 4, "a"));
    expect(herdrStateForRun(state)).toBe("working");
  });

  test("matches frontend exclusions and ignores other runs and gateway approvals", () => {
    let state = initialRunBlockState("run-1");
    state = applyRunBlockFrame(state, approval("run-2", 1, "other"));
    state = applyRunBlockFrame(
      state,
      native("run-1", 2, "approval.requested", {
        id: "safe",
        sessionID: "session-1",
        answered_by: "safe-operations",
      }),
    );
    state = applyRunBlockFrame(
      state,
      native(
        "run-1",
        3,
        "gateway.approval.requested",
        {
          requestId: "gateway",
          status: "pending",
        },
        "useAgent-gateway",
      ),
    );
    state = applyRunBlockFrame(
      state,
      native(
        "run-1",
        4,
        "gateway.approval.resolved",
        {
          requestId: "gateway",
          status: "expired",
        },
        "useAgent-gateway",
      ),
    );
    expect(herdrStateForRun(state)).toBe("working");
  });

  test("5,000 unrelated native frames preserve the state object", () => {
    const initial = initialRunBlockState("run-1");
    let state = initial;
    for (let seq = 1; seq <= 5_000; seq++) {
      state = applyRunBlockFrame(state, native("run-1", seq, "message.delta", { text: "work" }));
    }
    expect(state).toBe(initial);
  });

  test("full replays and native revisions converge without resolved-id memory", () => {
    const history = [approval("run-1", 1, "a"), approvalResponse("run-1", 2, "a")];
    let state = initialRunBlockState("run-1");
    for (const frame of [...history, ...history]) state = applyRunBlockFrame(state, frame);
    expect(herdrStateForRun(state)).toBe("working");
    state = applyRunBlockFrame(state, approvalResponse("run-1", 0, "early"));
    state = applyRunBlockFrame(state, approval("run-1", 3, "early"));
    expect(herdrStateForRun(state)).toBe("blocked");
    state = applyRunBlockFrame(
      state,
      native(
        "run-1",
        4,
        "approval.responded",
        {
          requestId: "early",
        },
        "t3",
        "event-0",
      ),
    );
    expect(herdrStateForRun(state)).toBe("working");
  });
});

const activeEnv = { HERDR_ENV: "1", HERDR_BIN_PATH: "/bin/herdr", HERDR_PANE_ID: "w1:p1" };

function reporterDeps(
  calls: string[][],
  pane: string | Promise<string> = JSON.stringify({
    result: { type: "pane_info", pane: { agent_status: "idle" } },
  }),
  spawnReport?: (argv: readonly string[]) => { exited: Promise<number>; kill(): void },
): HerdrReporterDeps {
  return {
    spawn: (argv, capture) => {
      calls.push([...argv]);
      if (capture) return { exited: Promise.resolve(0), stdout: Promise.resolve(pane), kill() {} };
      return spawnReport?.(argv) ?? { exited: Promise.resolve(0), kill() {} };
    },
    nowNs: () => 100n,
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
  };
}

describe("Herdr reporter", () => {
  test("is off for each missing pane variable", () => {
    const deps = reporterDeps([]);
    expect(createHerdrReporter({ HERDR_BIN_PATH: "h", HERDR_PANE_ID: "p" }, deps)).toBeNull();
    expect(createHerdrReporter({ HERDR_ENV: "1", HERDR_PANE_ID: "p" }, deps)).toBeNull();
    expect(createHerdrReporter({ HERDR_ENV: "1", HERDR_BIN_PATH: "h" }, deps)).toBeNull();
    expect(createHerdrReporter({ ...activeEnv, HERDR_ENV: "0" }, deps)).toBeNull();
  });

  test("queries ownership, accepts no agent or useagent, and uses exact report argv", async () => {
    for (const pane of [{}, { agent: "useagent" }]) {
      const calls: string[][] = [];
      const deps = reporterDeps(calls, JSON.stringify({ result: { pane } }));
      const reporter = createHerdrReporter(activeEnv, deps)!;
      await reporter.finish("idle");
      expect(calls[0]).toEqual(["/bin/herdr", "pane", "get", "w1:p1"]);
      expect(calls[1]!.slice(0, 10)).toEqual([
        "/bin/herdr",
        "pane",
        "report-agent",
        "w1:p1",
        "--source",
        "useagent:cli",
        "--agent",
        "useagent",
        "--state",
        "idle",
      ]);
    }
  });

  test("releases with exact argv after timeout and lost contact", async () => {
    for (const status of ["timeout", "lost-contact"] as const) {
      const calls: string[][] = [];
      const integration = createHerdrRunIntegration(
        activeEnv,
        { baseUrl: "u", apiKey: "k" },
        reporterDeps(calls),
      )!;
      await integration.finished(status);
      expect(calls).toEqual([
        ["/bin/herdr", "pane", "get", "w1:p1"],
        [
          "/bin/herdr",
          "pane",
          "release-agent",
          "w1:p1",
          "--source",
          "useagent:cli",
          "--agent",
          "useagent",
          "--seq",
          "101",
        ],
      ]);
    }
  });

  test("stays silent for another agent, bad JSON, failed query, or query timeout", async () => {
    for (const output of [JSON.stringify({ result: { pane: { agent: "codex" } } }), "not json"]) {
      const calls: string[][] = [];
      await createHerdrReporter(activeEnv, reporterDeps(calls, output))!.finish("idle");
      expect(calls).toHaveLength(1);
    }
    const failedCalls: string[][] = [];
    const failed: HerdrReporterDeps = {
      ...reporterDeps(failedCalls),
      spawn: (argv) => {
        failedCalls.push([...argv]);
        return { exited: Promise.resolve(1), stdout: Promise.resolve(""), kill() {} };
      },
    };
    await createHerdrReporter(activeEnv, failed)!.finish("idle");
    expect(failedCalls).toHaveLength(1);

    const timeoutCalls: string[][] = [];
    let killed = 0;
    const timeout: HerdrReporterDeps = {
      ...reporterDeps(timeoutCalls),
      timeoutMs: 5,
      spawn: (argv) => {
        timeoutCalls.push([...argv]);
        return {
          exited: new Promise(() => {}),
          stdout: new Promise(() => {}),
          kill: () => {
            killed++;
          },
        };
      },
    };
    await createHerdrReporter(activeEnv, timeout)!.finish("idle");
    expect(timeoutCalls).toHaveLength(1);
    expect(killed).toBe(1);
  });

  test("coalesces queued states, increases seq, and uses a 1000ms child timeout", async () => {
    const calls: string[][] = [];
    const timeouts: number[] = [];
    let release!: () => void;
    const held = new Promise<number>((resolve) => {
      release = () => resolve(0);
    });
    let reports = 0;
    const deps: HerdrReporterDeps = {
      ...reporterDeps(calls, undefined, () => ({
        exited: reports++ === 0 ? held : Promise.resolve(0),
        kill() {},
      })),
      setTimeout: (fn, ms) => {
        timeouts.push(ms);
        return setTimeout(fn, ms);
      },
    };
    const reporter = createHerdrReporter(activeEnv, deps)!;
    reporter.report("working");
    await Promise.resolve();
    reporter.report("blocked");
    reporter.report("working");
    reporter.report("blocked");
    release();
    await reporter.finish("blocked");
    const reportsOnly = calls.filter((argv) => argv[2] === "report-agent");
    expect(reportsOnly.map((argv) => argv[argv.indexOf("--state") + 1])).toEqual(["working", "blocked"]);
    expect(BigInt(reportsOnly[1]![reportsOnly[1]!.indexOf("--seq") + 1]!)).toBeGreaterThan(
      BigInt(reportsOnly[0]![reportsOnly[0]!.indexOf("--seq") + 1]!),
    );
    expect(calls.some((argv) => argv[2] === "report-metadata" && argv.includes("--clear-state-labels"))).toBe(
      true,
    );
    expect(timeouts.every((ms) => ms === 1000)).toBe(true);
  });

  test("an agent taking the pane silences later reports", async () => {
    const calls: string[][] = [];
    let gets = 0;
    const deps: HerdrReporterDeps = {
      ...reporterDeps(calls),
      spawn: (argv, capture) => {
        calls.push([...argv]);
        if (!capture) return { exited: Promise.resolve(0), kill() {} };
        const agent = ++gets > 2 ? "codex" : undefined;
        return {
          exited: Promise.resolve(0),
          stdout: Promise.resolve(JSON.stringify({ result: { pane: { agent } } })),
          kill() {},
        };
      },
    };
    const reporter = createHerdrReporter(activeEnv, deps)!;
    await reporter.finish("working");
    await reporter.finish("idle");
    reporter.report("blocked");
    await reporter.finish("blocked");
    expect(calls.filter((argv) => argv[2]?.startsWith("report-"))).toHaveLength(2);
    expect(calls.some((argv) => argv.includes("idle"))).toBe(false);
  });

  test("retries the latest state once and records it only after success", async () => {
    const calls: string[][] = [];
    let fail!: () => void;
    let started!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    let reports = 0;
    const deps = reporterDeps(calls, undefined, () => {
      if (reports++ > 0) return { exited: Promise.resolve(0), kill() {} };
      return {
        exited: new Promise<number>((resolve) => {
          fail = () => resolve(1);
          started();
        }),
        kill() {},
      };
    });
    const reporter = createHerdrReporter(activeEnv, deps)!;
    reporter.report("working");
    await firstStarted;
    reporter.report("blocked");
    fail();
    await reporter.finish("blocked");
    expect(reports).toBe(2);
    expect(
      calls.filter((argv) => argv[2] === "report-agent").map((argv) => argv[argv.indexOf("--state") + 1]),
    ).toEqual(["working", "blocked"]);
    const count = calls.length;
    await reporter.finish("blocked");
    expect(calls).toHaveLength(count);
  });

  test("a permanently timing-out report stops after one retry", async () => {
    const calls: string[][] = [];
    let killed = 0;
    const deps = reporterDeps(calls, undefined, () => ({
      exited: new Promise(() => {}),
      kill: () => {
        killed++;
      },
    }));
    const reporter = createHerdrReporter(activeEnv, { ...deps, timeoutMs: 5 })!;
    await reporter.finish("idle");
    expect(calls.filter((argv) => argv[2] === "report-agent")).toHaveLength(2);
    expect(killed).toBe(2);
  });

  test("an approval joining a waiting question does not report blocked again", async () => {
    const calls: string[][] = [];
    // Every report fails, so nothing but the sink itself can tell a repeat.
    const sink = createHerdrRunStatusSink(
      activeEnv,
      reporterDeps(calls, undefined, () => ({ exited: Promise.resolve(1), kill() {} })),
    )!;
    const states = async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return calls
        .filter((argv) => argv[2] === "report-agent")
        .map((argv) => argv[argv.indexOf("--state") + 1]);
    };
    sink.changed("question");
    expect(await states()).toEqual(["blocked", "blocked"]);
    sink.changed("permission");
    expect(await states()).toEqual(["blocked", "blocked"]);
    sink.changed(null);
    expect(await states()).toEqual(["blocked", "blocked", "working", "working"]);
  });

  test("finish cannot lose a report in the child-exit microtask gap", async () => {
    for (let turns = 0; turns <= 12; turns++) {
      const calls: string[][] = [];
      const reporter = createHerdrReporter(activeEnv, reporterDeps(calls))!;
      reporter.report("working");
      for (let i = 0; i < turns; i++) await Promise.resolve();
      await reporter.finish("idle");
      expect(
        calls
          .filter((argv) => argv[2] === "report-agent")
          .at(-1)
          ?.includes("idle"),
      ).toBe(true);
    }
  });

  test("failed finish sets visible idle and done labels before idle", async () => {
    const calls: string[][] = [];
    await createHerdrReporter(activeEnv, reporterDeps(calls))!.finish("idle", true);
    expect(calls.map((argv) => argv[2])).toEqual(["get", "report-metadata", "get", "report-agent"]);
    expect(calls[1]).toContain("idle=failed");
    expect(calls[1]).toContain("done=failed");
    expect(calls[1]![calls[1]!.indexOf("--ttl-ms") + 1]).toBe("60000");
  });

  test("awaits the final child and ignores spawn failures", async () => {
    let release!: () => void;
    let settled = false;
    const exited = new Promise<number>((resolve) => {
      release = () => resolve(0);
    });
    const reporter = createHerdrReporter(
      activeEnv,
      reporterDeps([], undefined, () => ({ exited, kill() {} })),
    )!;
    const finished = reporter.finish("idle").then(() => {
      settled = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);
    release();
    await finished;
    expect(settled).toBe(true);

    const deps: HerdrReporterDeps = {
      ...reporterDeps([]),
      spawn: (_argv, capture) => {
        if (capture)
          return {
            exited: Promise.resolve(0),
            stdout: Promise.resolve(JSON.stringify({ result: { pane: {} } })),
            kill() {},
          };
        throw new Error("no Herdr");
      },
    };
    await expect(createHerdrReporter(activeEnv, deps)!.finish("idle")).resolves.toBeUndefined();
  });
});

test("SSE reader handles CRLF, comments, multiline data, and split UTF-8", async () => {
  const encoded = new TextEncoder().encode(
    ': hi\r\nevent: native\r\ndata: {"text":\r\ndata: "ok 😀"}\r\n\r\n',
  );
  const emoji = encoded.indexOf(0xf0);
  const chunks = [encoded.slice(0, emoji + 1), encoded.slice(emoji + 1, emoji + 3), encoded.slice(emoji + 3)];
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks.shift();
      if (chunk) controller.enqueue(chunk);
      else controller.close();
    },
  });
  const frames: [string, string][] = [];
  await readEventStream(stream, (name, data) => frames.push([name, data]));
  expect(frames).toEqual([["native", '{"text":\n"ok 😀"}']]);
});
