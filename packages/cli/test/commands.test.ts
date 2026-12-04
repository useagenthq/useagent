import { describe, expect, test } from "bun:test";
import { AgentClientError } from "@useagent/agent-client/api";
import { fanCommand, runCommand, statusCommand, type CommandIO } from "../src/commands";
import { CliError, toCliError } from "../src/errors";
import { fakeClient, makeApiRun } from "./fake-client";

function captureIO(files: Record<string, string> = {}): CommandIO & { stdout: string[]; stderr: string[]; written: Record<string, string> } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const written: Record<string, string> = {};
  return {
    stdout,
    stderr,
    written,
    out: (line) => stdout.push(line),
    err: (line) => stderr.push(line),
    readFile: async (path) => {
      const data = files[path];
      if (data === undefined) throw new Error(`no such file: ${path}`);
      return data;
    },
    writeFile: async (path, data) => {
      written[path] = data;
    },
  };
}

describe("runCommand", () => {
  test("prints the run id + url and returns 0 without --watch", async () => {
    const io = captureIO();
    const code = await runCommand(fakeClient(), { prompt: "hi", repos: [], watch: false }, io);
    expect(code).toBe(0);
    expect(io.stdout).toEqual(["run run_x", "https://fleet.test/session/run_x"]);
  });

  test("with --watch streams status lines then the final answer", async () => {
    const io = captureIO();
    const client = fakeClient({
      awaitSettled: async (runId, options) => {
        options?.onPoll?.(makeApiRun({ id: runId, status: "running" }));
        return { runId, status: "completed", run: makeApiRun({ id: runId, status: "completed", summary: "the answer" }), answer: "the answer", url: `https://fleet.test/session/${runId}` };
      },
    });
    const code = await runCommand(client, { prompt: "hi", repos: [], watch: true }, io);
    expect(code).toBe(0);
    expect(io.stderr).toContain("... running");
    expect(io.stderr).toContain("status: completed");
    expect(io.stdout).toContain("the answer");
  });
});

describe("a refused API key", () => {
  const rejected = (status: number) => async () => {
    throw new AgentClientError("http_error", `POST /api/runs -> HTTP ${status}`, status);
  };

  test("run fails with the rejected-key message and exit 1 on a 401", async () => {
    const io = captureIO();
    const error = await runCommand(fakeClient({ dispatch: rejected(401) }), { prompt: "hi", repos: [], watch: false }, io).catch(
      (e: unknown) => e,
    );
    const failure = toCliError(error, "https://fleet.test");

    expect(failure.exitCode).toBe(1);
    expect(failure.message).toContain("did not accept USEAGENT_API_KEY (HTTP 401)");
    expect(failure.message).toContain("Settings, API keys (https://fleet.test/settings#apikeys)");
    expect(io.stdout).toEqual([]);
  });

  test("status reports a 403 as refused access, not a bad key", async () => {
    const error = await statusCommand(fakeClient({ getRun: rejected(403) }), { runId: "run_7" }, captureIO()).catch(
      (e: unknown) => e,
    );
    const failure = toCliError(error, "https://fleet.test");

    expect(failure.exitCode).toBe(1);
    expect(failure.message).toContain("accepted USEAGENT_API_KEY but refused the request (HTTP 403)");
    expect(failure.message).not.toContain("Create a key");
  });

  test("fan fails once with the rejected-key message when every dispatch got a 401", async () => {
    const io = captureIO({ "tasks.jsonl": '{"prompt":"a"}\n{"prompt":"b"}\n' });
    const client = fakeClient({
      dispatchMany: async (tasks) =>
        tasks.map((task) => ({ ok: false as const, task, error: "POST /api/runs -> HTTP 401", status: 401 })),
    });
    const error = await fanCommand(client, { file: "tasks.jsonl", parallel: 2 }, io).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(CliError);
    expect((error as CliError).exitCode).toBe(1);
    expect((error as CliError).message).toContain("Settings, API keys (https://fleet.test/settings#apikeys)");
    expect(io.stdout).toEqual([]);
  });
});

describe("statusCommand", () => {
  test("prints status + url + answer for a known run", async () => {
    const io = captureIO();
    const code = await statusCommand(fakeClient(), { runId: "run_7" }, io);
    expect(code).toBe(0);
    expect(io.stderr).toContain("status: completed");
    expect(io.stdout).toContain("https://fleet.test/session/run_7");
    expect(io.stdout).toContain("done");
  });

  test("returns 1 for an unknown run", async () => {
    const io = captureIO();
    const client = fakeClient({ getRun: async (runId) => ({ runId, status: "unknown", run: null, answer: "", url: "u" }) });
    expect(await statusCommand(client, { runId: "missing" }, io)).toBe(1);
    expect(io.stderr.join("\n")).toContain("not found");
  });
});

describe("fanCommand", () => {
  const tasksFile = { "tasks.jsonl": '{"prompt":"a"}\n{"prompt":"b"}\n' };

  test("dispatches, settles, writes JSONL to --out, and prints a summary", async () => {
    const io = captureIO(tasksFile);
    const code = await fanCommand(fakeClient(), { file: "tasks.jsonl", parallel: 4, out: "results.jsonl" }, io);
    expect(code).toBe(0);
    const lines = io.written["results.jsonl"]!.trimEnd().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!)).toMatchObject({ prompt: "a", status: "completed" });
    expect(io.stderr.join("\n")).toContain("2 task(s):");
  });

  test("with --qc records a verdict per task", async () => {
    const io = captureIO(tasksFile);
    const code = await fanCommand(fakeClient(), { file: "tasks.jsonl", parallel: 2, qc: "check it" }, io);
    expect(code).toBe(0);
    const printed = io.stdout.join("\n").trimEnd().split("\n");
    expect(JSON.parse(printed[0]!)).toMatchObject({ verdict: "pass" });
  });

  test("isolates a dispatch failure and returns exit 1", async () => {
    const io = captureIO(tasksFile);
    const client = fakeClient({
      dispatchMany: async (tasks) => [
        { ok: true, task: tasks[0]!, run: { runId: "run_0", status: "queued", url: "u0" } },
        { ok: false, task: tasks[1]!, error: "GET /api/runs -> HTTP 500" },
      ],
    });
    const code = await fanCommand(client, { file: "tasks.jsonl", parallel: 2 }, io);
    expect(code).toBe(1);
    const printed = io.stdout.join("\n").trimEnd().split("\n");
    expect(JSON.parse(printed[1]!)).toMatchObject({ status: "dispatch_error", error: "GET /api/runs -> HTTP 500" });
  });

  test("keeps every result when all dispatches failed but only some for the key", async () => {
    const io = captureIO(tasksFile);
    const client = fakeClient({
      dispatchMany: async (tasks) => [
        { ok: false, task: tasks[0]!, error: "POST /api/runs -> HTTP 429", status: 429 },
        { ok: false, task: tasks[1]!, error: "POST /api/runs -> HTTP 401", status: 401 },
      ],
    });
    const code = await fanCommand(client, { file: "tasks.jsonl", parallel: 2 }, io);
    expect(code).toBe(1);
    const rows = io.stdout.join("\n").trimEnd().split("\n").map((line) => JSON.parse(line));
    expect(rows.map((row) => row.status)).toEqual(["dispatch_error", "dispatch_error"]);
    expect(rows[0].error).toContain("HTTP 429");
  });

  test("keeps the results of a batch where only some dispatches got a 401", async () => {
    const io = captureIO(tasksFile);
    const client = fakeClient({
      dispatchMany: async (tasks) => [
        { ok: true, task: tasks[0]!, run: { runId: "run_0", status: "queued", url: "u0" } },
        { ok: false, task: tasks[1]!, error: "POST /api/runs -> HTTP 401", status: 401 },
      ],
    });
    const code = await fanCommand(client, { file: "tasks.jsonl", parallel: 2 }, io);
    expect(code).toBe(1);
    const rows = io.stdout.join("\n").trimEnd().split("\n").map((line) => JSON.parse(line));
    expect(rows.map((row) => row.status)).toEqual(["completed", "dispatch_error"]);
  });

  test("preserves every result when one settle call fails", async () => {
    const io = captureIO(tasksFile);
    const client = fakeClient({
      awaitSettled: async (runId) => {
        if (runId === "run_1") throw new Error("poll failed");
        return {
          runId,
          status: "completed",
          run: null,
          answer: "done",
          url: `https://fleet.test/session/${runId}`,
        };
      },
    });
    const code = await fanCommand(client, { file: "tasks.jsonl", parallel: 2 }, io);
    expect(code).toBe(1);
    const rows = io.stdout.join("\n").trimEnd().split("\n").map((line) => JSON.parse(line));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ status: "completed", answer: "done" });
    expect(rows[1]).toMatchObject({ status: "settle_error", error: "poll failed" });
  });

  test("preserves completed work when verification fails", async () => {
    const io = captureIO(tasksFile);
    const client = fakeClient({ verify: async () => { throw new Error("verifier unavailable"); } });
    const code = await fanCommand(
      client,
      { file: "tasks.jsonl", parallel: 2, qc: "verify" },
      io,
    );
    expect(code).toBe(1);
    const rows = io.stdout.join("\n").trimEnd().split("\n").map((line) => JSON.parse(line));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      status: "verification_error",
      answer: "done",
      verdict: "unknown",
      error: "verifier unavailable",
    });
  });
  test("with --qc a verifier run that fails or times out is a verification error, not a pass", async () => {
    const io = captureIO(tasksFile);
    const client = fakeClient({
      verify: async (runId) => ({
        verdict: runId === "run_0" ? "pass" : "unknown",
        evidence: runId === "run_0" ? "VERDICT: PASS" : "",
        runId: `${runId}:qc`,
        status: runId === "run_0" ? "failed" : "timeout",
        url: `https://fleet.test/session/${runId}:qc`,
      }),
    });
    const code = await fanCommand(client, { file: "tasks.jsonl", parallel: 2, qc: "verify" }, io);
    expect(code).toBe(1);
    const rows = io.stdout.join("\n").trimEnd().split("\n").map((line) => JSON.parse(line));
    expect(rows[0]).toMatchObject({
      status: "verification_error",
      answer: "done",
      verdict: "unknown",
      error: "verifier run run_0:qc did not complete (failed)",
    });
    expect(rows[1]).toMatchObject({
      status: "verification_error",
      verdict: "unknown",
      error: "verifier run run_1:qc did not complete (timeout)",
    });
  });

  test("with --qc a verifier that gives no verdict fails the batch", async () => {
    const io = captureIO(tasksFile);
    const client = fakeClient({
      verify: async (runId) => ({
        verdict: "unknown",
        evidence: "Looks fine to me.",
        runId: `${runId}:qc`,
        status: "completed",
        url: `https://fleet.test/session/${runId}:qc`,
      }),
    });
    const code = await fanCommand(client, { file: "tasks.jsonl", parallel: 2, qc: "verify" }, io);
    expect(code).toBe(1);
    const rows = io.stdout.join("\n").trimEnd().split("\n").map((line) => JSON.parse(line));
    expect(rows.map((row) => [row.status, row.verdict])).toEqual([
      ["completed", "unknown"],
      ["completed", "unknown"],
    ]);
    expect(io.stderr.join("\n")).toContain("verdicts: 2 unknown");
  });

  test("with --qc only completed work is sent to the verifier", async () => {
    const io = captureIO(tasksFile);
    const verified: string[] = [];
    const client = fakeClient({
      awaitSettled: async (runId) => ({
        runId,
        status: runId === "run_0" ? "completed" : "timeout",
        run: null,
        answer: runId === "run_0" ? "done" : "",
        url: `https://fleet.test/session/${runId}`,
      }),
      verify: async (runId) => {
        verified.push(runId);
        return { verdict: "pass", evidence: "VERDICT: PASS", runId: `${runId}:qc`, status: "completed", url: `https://fleet.test/session/${runId}:qc` };
      },
    });
    const code = await fanCommand(client, { file: "tasks.jsonl", parallel: 2, qc: "verify" }, io);
    expect(code).toBe(1);
    expect(verified).toEqual(["run_0"]);
    const rows = io.stdout.join("\n").trimEnd().split("\n").map((line) => JSON.parse(line));
    expect(rows[0]).toMatchObject({ status: "completed", verdict: "pass" });
    expect(rows[1]).toMatchObject({ status: "timeout" });
    expect(rows[1].verdict).toBeUndefined();
  });
});
