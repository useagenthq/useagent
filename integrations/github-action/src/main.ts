import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { AgentClientError } from "@useagent/agent-client/api";
import {
  DEFAULT_SETTLE_TIMEOUT_MS,
  createFleetClient,
  type DispatchedRun,
  type FleetClient,
  type FleetTask,
  type SettledRun,
} from "@useagent/agent-client/fleet";
import {
  actionShouldFail,
  commentBody,
  commentNumberForEvent,
  actionOutputValue,
  promptForRun,
} from "./helpers";

type Env = Record<string, string | undefined>;
const TRANSIENT_RETRY_DELAY_MS = 250;

function required(env: Env, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`${name} is required.`);
  return value;
}

function optional(value: string | undefined): string | undefined {
  return value?.trim() || undefined;
}

function timeoutMs(value: string | undefined): number | undefined {
  const input = optional(value);
  if (input === undefined) return undefined;
  const minutes = Number(input);
  const milliseconds = minutes * 60_000;
  if (!Number.isFinite(minutes) || minutes <= 0 || !Number.isFinite(milliseconds)) {
    throw new Error("timeout-minutes must be a positive number.");
  }
  return milliseconds;
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function eventPayload(env: Env): unknown | null {
  const path = env.GITHUB_EVENT_PATH;
  if (!path || !existsSync(path)) {
    console.log("No GitHub event payload was available, so no comment will be posted.");
    return null;
  }
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    console.log("The GitHub event payload could not be read, so no comment will be posted.");
    return null;
  }
}

function writeOutputs(env: Env, values: Readonly<Record<string, string>>): void {
  const path = required(env, "GITHUB_OUTPUT");
  appendFileSync(path, Object.entries(values).map(([name, value]) => actionOutputValue(name, value)).join(""));
}

// One key per workflow run attempt, job and task, so a retried POST replays the same
// run while two action steps (or matrix legs with different prompts) in one workflow
// run still start their own runs. The `action:` prefix keeps the key out of the
// namespaces the server reserves for its own keys.
function idempotencyKey(env: Env, task: Pick<FleetTask, "prompt" | "engine" | "model">): string | undefined {
  const runId = optional(env.GITHUB_RUN_ID);
  if (!runId) return undefined;
  const taskHash = createHash("sha256")
    .update(JSON.stringify([task.prompt, task.engine ?? "", task.model ?? ""]))
    .digest("hex")
    .slice(0, 16);
  return [
    "action",
    required(env, "GITHUB_REPOSITORY"),
    runId,
    required(env, "GITHUB_RUN_ATTEMPT"),
    optional(env.GITHUB_JOB) ?? "",
    taskHash,
  ].join(":");
}

function isTransientPollError(error: unknown): boolean {
  return error instanceof AgentClientError && (
    error.code === "network_error" ||
    (error.code === "http_error" && error.status !== undefined && error.status >= 500)
  );
}

export async function dispatchRun(
  client: Pick<FleetClient, "dispatch">,
  task: FleetTask,
): Promise<DispatchedRun> {
  try {
    return await client.dispatch(task);
  } catch (error) {
    if (!(error instanceof AgentClientError) || error.code !== "network_error") throw error;
    return client.dispatch(task);
  }
}

export async function awaitRunSettled(
  client: Pick<FleetClient, "awaitSettled">,
  runId: string,
  timeout: number | undefined,
  dependencies: {
    now?: () => number;
    sleep?: (milliseconds: number) => Promise<void>;
  } = {},
): Promise<SettledRun> {
  const now = dependencies.now ?? Date.now;
  const sleep = dependencies.sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  const deadline = now() + (timeout ?? DEFAULT_SETTLE_TIMEOUT_MS);
  let transientErrors = 0;

  for (;;) {
    try {
      return await client.awaitSettled(runId, { timeoutMs: Math.max(0, deadline - now()) });
    } catch (error) {
      transientErrors += 1;
      if (!isTransientPollError(error) || transientErrors >= 4) throw error;
      const remaining = Math.max(0, deadline - now());
      if (remaining === 0) throw error;
      await sleep(Math.min(TRANSIENT_RETRY_DELAY_MS, remaining));
    }
  }
}

async function postComment(env: Env, issueNumber: number, body: string): Promise<void> {
  const apiUrl = required(env, "GITHUB_API_URL").replace(/\/+$/, "");
  const repository = required(env, "GITHUB_REPOSITORY");
  if (!/^[^/]+\/[^/]+$/.test(repository)) throw new Error("GITHUB_REPOSITORY must be owner/name.");
  const token = required(env, "GITHUB_TOKEN");
  const response = await fetch(`${apiUrl}/repos/${repository}/issues/${issueNumber}/comments`, {
    method: "POST",
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "x-github-api-version": "2022-11-28",
    },
    body: JSON.stringify({ body }),
  });
  if (!response.ok) throw new Error(`GitHub comment request failed with HTTP ${response.status}.`);
}

export async function run(env: Env = process.env): Promise<void> {
  const apiKey = required(env, "USEAGENT_API_KEY");
  const prompt = promptForRun(required(env, "USEAGENT_PROMPT"));
  const settleTimeoutMs = timeoutMs(env.USEAGENT_TIMEOUT_MINUTES);
  required(env, "GITHUB_OUTPUT");
  const payload = eventPayload(env);
  const eventName = env.GITHUB_EVENT_NAME?.trim() ?? "";
  const issueNumber = payload === null ? null : commentNumberForEvent(eventName, payload);
  if (payload !== null && issueNumber === null) {
    console.log(`GitHub event ${eventName || "unknown"} has no issue or pull request to comment on.`);
  }

  const client = createFleetClient({
    apiKey,
    baseUrl: optional(env.USEAGENT_BASE_URL),
  });
  let dispatched: DispatchedRun;
  try {
    const task = { prompt, engine: optional(env.USEAGENT_ENGINE), model: optional(env.USEAGENT_MODEL) };
    dispatched = await dispatchRun(client, { ...task, idempotencyKey: idempotencyKey(env, task) });
  } catch (error) {
    writeOutputs(env, { status: "not-started" });
    if (issueNumber !== null && optional(env.GITHUB_TOKEN)) {
      try {
        await postComment(
          env,
          issueNumber,
          `UseAgent could not confirm that the run started.\n\nReason: ${reason(error)}`,
        );
      } catch (commentError) {
        console.error(`Could not post the GitHub comment: ${reason(commentError)}`);
      }
    }
    console.error(`UseAgent could not confirm that the run started: ${reason(error)}`);
    process.exitCode = 1;
    return;
  }
  console.log(`Started UseAgent run ${dispatched.runId}.`);
  writeOutputs(env, { "run-id": dispatched.runId, url: dispatched.url });

  let settled: SettledRun;
  try {
    settled = await awaitRunSettled(client, dispatched.runId, settleTimeoutMs);
  } catch (error) {
    writeOutputs(env, { status: "unknown" });
    if (issueNumber !== null) {
      try {
        await postComment(
          env,
          issueNumber,
          `UseAgent run result could not be confirmed.\n\nReason: ${reason(error)}\n\nThe run may still be going.\n\nThread: ${dispatched.url}`,
        );
      } catch (commentError) {
        console.error(`Could not post the GitHub comment: ${reason(commentError)}`);
      }
    }
    console.error(`UseAgent run result could not be confirmed: ${reason(error)}`);
    process.exitCode = 1;
    return;
  }
  writeOutputs(env, { status: settled.status });

  let commentFailed = false;
  if (issueNumber !== null) {
    try {
      await postComment(env, issueNumber, commentBody(settled.status, settled.answer, settled.url));
      console.log(`Posted the UseAgent result on GitHub issue or pull request ${issueNumber}.`);
    } catch (error) {
      commentFailed = true;
      console.error(`Could not post the GitHub comment: ${reason(error)}`);
    }
  }

  if (actionShouldFail(settled.status, commentFailed)) process.exitCode = 1;
}

if (import.meta.main) {
  try {
    await run();
  } catch (error) {
    console.error(`UseAgent action failed: ${reason(error)}`);
    process.exitCode = 1;
  }
}
