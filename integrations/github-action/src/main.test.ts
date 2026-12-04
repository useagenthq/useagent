import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AgentClientError, type DispatchedRun, type SettledRun } from "@useagent/agent-client";
import { awaitRunSettled, dispatchRun } from "./main";

interface Scenario {
  readonly status?: "completed" | "failed" | "running";
  readonly summary?: string | null;
  readonly eventName?: string;
  readonly event?: unknown;
  readonly eventPath?: string;
  readonly commentStatus?: number;
  readonly dispatchStatus?: number;
  readonly pollStatus?: number;
  readonly pollStatuses?: number[];
  readonly prompt?: string;
  readonly extraEnv?: Record<string, string>;
}

interface ActionResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly output: string;
  readonly requests: Array<{
    path: string;
    method: string;
    body: unknown;
    authorization: string | null;
    idempotencyKey: string | null;
  }>;
  readonly baseUrl: string;
}

const actionDir = resolve(import.meta.dir, "..");
const tempDirs: string[] = [];

afterEach(() => {
  for (const path of tempDirs.splice(0)) rmSync(path, { recursive: true, force: true });
});

function runRow(status: "completed" | "failed" | "running", summary: string | null): Record<string, unknown> {
  return {
    id: "run_37",
    org_id: "org-1",
    user_id: "user-1",
    prompt: "fix the typo",
    model: "openai/gpt-5.6",
    engine: "codex",
    status,
    summary,
    duration_ms: 20,
    parent_run_id: null,
    child_session: false,
    thread_id: "run_37",
    engine_session_id: null,
    sandbox_id: null,
    repo: null,
    repos: [],
    repo_specs: [],
    resolved_resources: [],
    memory_scope: "org",
    skill_id: null,
    skill_version: null,
    skill_content_hash: null,
    uploads: [],
    created_at: "2026-12-03T00:00:00.000Z",
    updated_at: "2026-12-03T00:00:01.000Z",
    steps: [],
  };
}

async function bounded<T>(promise: Promise<T>, label: string, milliseconds = 5_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} exceeded its test deadline`)), milliseconds);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function runAction(scenario: Scenario = {}): Promise<ActionResult> {
  const requests: ActionResult["requests"] = [];
  const status = scenario.status ?? "completed";
  const summary = scenario.summary === undefined ? "Fixed the typo." : scenario.summary;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const body = request.method === "POST" ? await request.json() : null;
      requests.push({
        path: url.pathname + url.search,
        method: request.method,
        body,
        authorization: request.headers.get("authorization"),
        idempotencyKey: request.headers.get("idempotency-key"),
      });
      if (url.pathname === "/api/runs" && request.method === "POST") {
        return Response.json(
          scenario.dispatchStatus && scenario.dispatchStatus >= 400
            ? { message: "dispatch failed" }
            : { id: "run_37", status: "queued" },
          { status: scenario.dispatchStatus ?? 201 },
        );
      }
      if (url.pathname === "/api/runs/run_37" && url.search === "?thread=1") {
        const pollStatus = scenario.pollStatuses?.shift() ?? scenario.pollStatus ?? 200;
        return Response.json(
          pollStatus >= 400
            ? { message: "poll failed" }
            : { thread: [runRow(status, summary)] },
          { status: pollStatus },
        );
      }
      if (url.pathname === "/repos/useagenthq/useagent/issues/37/comments") {
        return Response.json(
          scenario.commentStatus && scenario.commentStatus >= 400 ? { message: "no" } : { id: 1 },
          { status: scenario.commentStatus ?? 201 },
        );
      }
      return Response.json({ message: "not found" }, { status: 404 });
    },
  });

  const temp = mkdtempSync(join(tmpdir(), "useagent-action-test-"));
  tempDirs.push(temp);
  const outputPath = join(temp, "output.txt");
  const eventPath = scenario.eventPath ?? join(temp, "event.json");
  if (scenario.eventPath === undefined) {
    writeFileSync(eventPath, JSON.stringify(scenario.event ?? { issue: { number: 37 } }));
    expect(existsSync(eventPath)).toBe(true);
  }

  const child = Bun.spawn([process.execPath, "run", "src/main.ts"], {
    cwd: actionDir,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      USEAGENT_API_KEY: "uak_test_secret",
      USEAGENT_PROMPT: scenario.prompt ?? "/useagent fix the typo",
      USEAGENT_ENGINE: "codex",
      USEAGENT_MODEL: "openai/gpt-5.6",
      USEAGENT_BASE_URL: server.url.origin,
      GITHUB_TOKEN: "github_test_token",
      GITHUB_API_URL: server.url.origin,
      GITHUB_REPOSITORY: "useagenthq/useagent",
      GITHUB_RUN_ID: "12345",
      GITHUB_RUN_ATTEMPT: "2",
      GITHUB_JOB: "agent",
      GITHUB_EVENT_NAME: scenario.eventName ?? "issues",
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_OUTPUT: outputPath,
      ...scenario.extraEnv,
    },
  });

  try {
    const exitCode = await bounded(child.exited, "action process");
    const [stdout, stderr] = await bounded(
      Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]),
      "action output",
    );
    const output = existsSync(outputPath) ? readFileSync(outputPath, "utf8") : "";
    if (output) expect(existsSync(outputPath)).toBe(true);
    return { exitCode, stdout, stderr, output, requests, baseUrl: server.url.origin };
  } catch (error) {
    child.kill();
    throw error;
  } finally {
    server.stop(true);
  }
}

function outputValues(output: string): Record<string, string> {
  const values: Record<string, string> = {};
  const lines = output.split("\n");
  for (let index = 0; index < lines.length && lines[index];) {
    const match = /^(run-id|status|url)<<(.+)$/.exec(lines[index]!);
    expect(match).not.toBeNull();
    const [, name, delimiter] = match!;
    const end = lines.indexOf(delimiter!, index + 1);
    expect(end).toBeGreaterThan(index);
    values[name!] = lines.slice(index + 1, end).join("\n");
    index = end + 1;
  }
  return values;
}

describe("GitHub Action entry point", () => {
  test("completed run posts the expected comment and outputs", async () => {
    const result = await runAction();

    expect(result.exitCode).toBe(0);
    expect(outputValues(result.output)).toEqual({
      "run-id": "run_37",
      url: `${result.baseUrl}/session/run_37`,
      status: "completed",
    });
    expect(result.requests[0]).toMatchObject({
      path: "/api/runs",
      method: "POST",
      body: { prompt: "fix the typo", engine: "codex", model: "openai/gpt-5.6" },
      authorization: "Bearer uak_test_secret",
      idempotencyKey: "action:useagenthq/useagent:12345:2:agent:a730d0832c44caa5",
    });
    expect(result.requests[2]).toMatchObject({
      path: "/repos/useagenthq/useagent/issues/37/comments",
      method: "POST",
      authorization: "Bearer github_test_token",
    });
    expect((result.requests[2]!.body as { body: string }).body).toBe(
      `UseAgent run completed.\n\nFixed the typo.\n\nThread: ${result.baseUrl}/session/run_37`,
    );
  });

  test("failed run posts the result and exits non-zero", async () => {
    const result = await runAction({ status: "failed", summary: null });

    expect(result.exitCode).toBe(1);
    expect(outputValues(result.output).status).toBe("failed");
    expect((result.requests[2]!.body as { body: string }).body).toContain(
      "UseAgent run failed.\n\nNo summary was returned.",
    );
  });

  test("event without an issue number starts the run and skips the comment", async () => {
    const result = await runAction({ eventName: "push", event: { ref: "refs/heads/main" } });

    expect(result.exitCode).toBe(0);
    expect(result.requests.map((request) => request.path)).toEqual([
      "/api/runs",
      "/api/runs/run_37?thread=1",
    ]);
    expect(result.stdout).toContain("GitHub event push has no issue or pull request to comment on.");
  });

  test("missing event payload starts the run and skips the comment", async () => {
    const result = await runAction({ eventPath: "/path/that/does/not/exist.json" });

    expect(result.exitCode).toBe(0);
    expect(result.requests).toHaveLength(2);
    expect(result.stdout).toContain("No GitHub event payload was available, so no comment will be posted.");
  });

  test("invalid event payload starts the run and skips the comment", async () => {
    const temp = mkdtempSync(join(tmpdir(), "useagent-action-bad-event-"));
    tempDirs.push(temp);
    const eventPath = join(temp, "event.json");
    writeFileSync(eventPath, "not json");
    expect(existsSync(eventPath)).toBe(true);

    const result = await runAction({ eventPath });
    expect(result.exitCode).toBe(0);
    expect(result.requests).toHaveLength(2);
    expect(result.stdout).toContain("The GitHub event payload could not be read, so no comment will be posted.");
  });

  test("failed comment post makes the action fail", async () => {
    const result = await runAction({ commentStatus: 403 });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(
      "Could not post the GitHub comment: GitHub comment request failed with HTTP 403.",
    );
  });

  test("one transient poll error retries awaitSettled and completes", async () => {
    const result = await runAction({ pollStatuses: [503, 200] });

    expect(result.exitCode).toBe(0);
    expect(outputValues(result.output).status).toBe("completed");
    expect(result.requests.filter((request) => request.path.includes("?thread=1"))).toHaveLength(2);
  });

  test("a fourth consecutive transient poll error reports unknown and comments", async () => {
    const result = await runAction({ pollStatuses: [503, 503, 503, 503] });

    expect(result.exitCode).toBe(1);
    expect(outputValues(result.output)).toEqual({
      "run-id": "run_37",
      url: `${result.baseUrl}/session/run_37`,
      status: "unknown",
    });
    expect(result.requests.filter((request) => request.path.includes("?thread=1"))).toHaveLength(4);
    expect((result.requests[5]!.body as { body: string }).body).toBe(
      `UseAgent run result could not be confirmed.\n\nReason: GET /api/runs/run_37?thread=1 -> HTTP 503\n\nThe run may still be going.\n\nThread: ${result.baseUrl}/session/run_37`,
    );
  });

  test("a failed dispatch reports not-started without claiming no run exists", async () => {
    const result = await runAction({ dispatchStatus: 503 });

    expect(result.exitCode).toBe(1);
    expect(outputValues(result.output)).toEqual({ status: "not-started" });
    expect(result.requests).toHaveLength(2);
    expect((result.requests[1]!.body as { body: string }).body).toBe(
      "UseAgent could not confirm that the run started.\n\nReason: POST /api/runs -> HTTP 503",
    );
  });

  test("timeout-minutes controls how long awaitSettled waits", async () => {
    const result = await runAction({
      status: "running",
      extraEnv: { USEAGENT_TIMEOUT_MINUTES: "0.000001" },
    });

    expect(result.exitCode).toBe(1);
    expect(outputValues(result.output).status).toBe("timeout");
  });

  test("invalid timeout-minutes fails before dispatch", async () => {
    const result = await runAction({ extraEnv: { USEAGENT_TIMEOUT_MINUTES: "zero" } });

    expect(result.exitCode).toBe(1);
    expect(result.requests).toHaveLength(0);
    expect(result.stderr).toContain(
      "UseAgent action failed: timeout-minutes must be a positive number.",
    );
  });

  test("empty prompt fails before dispatch", async () => {
    const result = await runAction({ prompt: "/useagent   " });

    expect(result.exitCode).toBe(1);
    expect(result.requests).toHaveLength(0);
    expect(result.stderr).toContain("UseAgent action failed: The UseAgent prompt is empty.");
  });

  test("missing comment token fails only after the run settles", async () => {
    const result = await runAction({ extraEnv: { GITHUB_TOKEN: "" } });

    expect(result.exitCode).toBe(1);
    expect(result.requests).toHaveLength(2);
    expect(result.stderr).toContain("Could not post the GitHub comment: GITHUB_TOKEN is required.");
  });

  test("missing API key fails before dispatch", async () => {
    const result = await runAction({ extraEnv: { USEAGENT_API_KEY: "" } });

    expect(result.exitCode).toBe(1);
    expect(result.requests).toHaveLength(0);
    expect(result.stderr).toContain("UseAgent action failed: USEAGENT_API_KEY is required.");
  });

  test("missing output path fails before dispatch", async () => {
    const result = await runAction({ extraEnv: { GITHUB_OUTPUT: "" } });

    expect(result.exitCode).toBe(1);
    expect(result.requests).toHaveLength(0);
    expect(result.stderr).toContain("UseAgent action failed: GITHUB_OUTPUT is required.");
  });

  test("missing GitHub API URL reports a comment failure", async () => {
    const result = await runAction({ extraEnv: { GITHUB_API_URL: "" } });

    expect(result.exitCode).toBe(1);
    expect(result.requests).toHaveLength(2);
    expect(result.stderr).toContain("Could not post the GitHub comment: GITHUB_API_URL is required.");
  });

  test("invalid repository name reports a comment failure", async () => {
    const result = await runAction({ extraEnv: { GITHUB_REPOSITORY: "useagenthq" } });

    expect(result.exitCode).toBe(1);
    expect(result.requests).toHaveLength(2);
    expect(result.stderr).toContain(
      "Could not post the GitHub comment: GITHUB_REPOSITORY must be owner/name.",
    );
  });

  test("empty optional engine and model are omitted", async () => {
    const result = await runAction({
      eventName: "push",
      event: {},
      extraEnv: { USEAGENT_ENGINE: "", USEAGENT_MODEL: "" },
    });

    expect(result.exitCode).toBe(0);
    expect(result.requests[0]!.body).toEqual({ prompt: "fix the typo" });
  });

  test("a different prompt in the same workflow run gets its own idempotency key", async () => {
    const result = await runAction({ prompt: "write the release notes" });

    expect(result.exitCode).toBe(0);
    expect(result.requests[0]!.idempotencyKey).toBe("action:useagenthq/useagent:12345:2:agent:bfd287360dc8a6ce");
  });

  test("missing workflow run ID omits the idempotency key", async () => {
    const result = await runAction({
      eventName: "push",
      event: {},
      extraEnv: { GITHUB_RUN_ID: "", GITHUB_RUN_ATTEMPT: "" },
    });

    expect(result.exitCode).toBe(0);
    expect(result.requests[0]!.idempotencyKey).toBeNull();
  });
});

test("dispatch retries one network_error with the same idempotency key", async () => {
  const tasks: unknown[] = [];
  const accepted: DispatchedRun = { runId: "run_37", status: "queued", url: "https://useagent.test/session/run_37" };
  const client = {
    async dispatch(task: unknown): Promise<DispatchedRun> {
      tasks.push(task);
      if (tasks.length === 1) throw new AgentClientError("network_error", "response was lost");
      return accepted;
    },
  };
  const task = { prompt: "fix", idempotencyKey: "owner/repo:123:2" };

  expect(await dispatchRun(client, task)).toEqual(accepted);
  expect(tasks).toEqual([task, task]);
});

test("awaitRunSettled keeps one deadline across three transient retries", async () => {
  let current = 1_000;
  const timeouts: number[] = [];
  let calls = 0;
  const settled: SettledRun = {
    runId: "run_37",
    status: "completed",
    run: null,
    answer: "done",
    url: "https://useagent.test/session/run_37",
  };
  const client = {
    async awaitSettled(_runId: string, options?: { timeoutMs?: number }): Promise<SettledRun> {
      timeouts.push(options?.timeoutMs ?? -1);
      calls += 1;
      if (calls <= 3) throw new AgentClientError("network_error", "temporary poll failure");
      return settled;
    },
  };

  const result = await awaitRunSettled(client, "run_37", 1_000, {
    now: () => current,
    sleep: async (milliseconds) => { current += milliseconds; },
  });

  expect(result).toEqual(settled);
  expect(timeouts).toEqual([1_000, 750, 500, 250]);
});

test("awaitRunSettled does not retry a 4xx or decode_error", async () => {
  for (const error of [
    new AgentClientError("http_error", "HTTP 404", 404),
    new AgentClientError("decode_error", "bad body"),
  ]) {
    let calls = 0;
    const client = {
      async awaitSettled(): Promise<SettledRun> {
        calls += 1;
        throw error;
      },
    };
    await expect(awaitRunSettled(client, "run_37", 1_000)).rejects.toBe(error);
    expect(calls).toBe(1);
  }
});
