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
  buildCiFixPrompt,
  collectBoundedFailureLogs,
  countCiFixAttempts,
  DEFAULT_MAX_CI_FIX_ATTEMPTS,
  extractCiFailure,
  formatCiFixComment,
  hasDuplicateCiFix,
  MAX_ALLOWED_CI_FIX_ATTEMPTS,
} from "./fix-ci";
import { createGitHubClient } from "./github-api";
import {
  actionOutputValue,
  actionShouldFail,
  commentBody,
  commentNumberForEvent,
  promptForRun,
} from "./helpers";
import {
  buildPrReviewPrompt,
  DEFAULT_MAX_REVIEW_FINDINGS,
  isCommitAlreadyReviewed,
  MAX_ALLOWED_REVIEW_FINDINGS,
  parseReviewFindings,
  postPullRequestReview,
} from "./pr-review";
import {
  asNonEmptyString,
  asObject,
  asPositiveInteger,
  parseBooleanFlag,
  parseBoundedInt,
  validateEventRepository,
  validateRepositoryName,
  validateSameRepoPullRequest,
} from "./security";

type Env = Record<string, string | undefined>;
const TRANSIENT_RETRY_DELAY_MS = 250;
const PR_REVIEW_ACTIONS = new Set(["opened", "synchronize"]);
const CI_EVENTS = new Set(["workflow_run", "check_suite", "check_run"]);
const OPT_IN_EVENTS = new Set(["pull_request", "pull_request_target", "workflow_run", "check_suite", "check_run"]);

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

function eventPayload(env: Env, silent = false): unknown | null {
  const path = env.GITHUB_EVENT_PATH;
  if (!path || !existsSync(path)) {
    if (!silent) console.log("No GitHub event payload was available, so no comment will be posted.");
    return null;
  }
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    if (!silent) console.log("The GitHub event payload could not be read, so no comment will be posted.");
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

function scopedIdempotencyKey(env: Env, scope: string, parts: readonly string[]): string | undefined {
  const runId = optional(env.GITHUB_RUN_ID);
  if (!runId) return undefined;
  const hash = createHash("sha256")
    .update(JSON.stringify([scope, ...parts]))
    .digest("hex")
    .slice(0, 16);
  return [
    "action",
    scope,
    validateRepositoryName(env.GITHUB_REPOSITORY),
    runId,
    required(env, "GITHUB_RUN_ATTEMPT"),
    optional(env.GITHUB_JOB) ?? "",
    hash,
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
  const github = createGitHubClient({
    apiUrl: required(env, "GITHUB_API_URL"),
    repository: required(env, "GITHUB_REPOSITORY"),
    token: required(env, "GITHUB_TOKEN"),
  });
  await github.postIssueComment(issueNumber, body);
}

async function runPrReviewMode(env: Env, eventName: string): Promise<void> {
  if (eventName === "pull_request_target") {
    writeOutputs(env, { status: "skipped" });
    console.error("Automated PR review is rejected on pull_request_target events to protect repository secrets.");
    process.exitCode = 1;
    return;
  }
  if (eventName !== "pull_request") {
    writeOutputs(env, { status: "skipped" });
    console.log(`Automated PR review only runs on pull_request events (received ${eventName || "unknown"}).`);
    return;
  }

  const payload = eventPayload(env, true);
  const repository = validateRepositoryName(env.GITHUB_REPOSITORY);
  const repoCheck = validateEventRepository(repository, payload);
  if (!repoCheck.ok) {
    writeOutputs(env, { status: "skipped" });
    console.error(`Automated PR review rejected: ${repoCheck.reason}`);
    process.exitCode = 1;
    return;
  }

  const root = asObject(payload)!;
  const action = asNonEmptyString(root.action)?.toLowerCase() ?? "";
  if (!PR_REVIEW_ACTIONS.has(action)) {
    writeOutputs(env, { status: "skipped" });
    console.log(`Skipping PR review for pull_request action "${action || "unknown"}".`);
    return;
  }

  const prCheck = validateSameRepoPullRequest(repository, root.pull_request, {
    defaultBranch: repoCheck.defaultBranch,
  });
  if (!prCheck.ok) {
    writeOutputs(env, { status: "skipped" });
    if (prCheck.kind === "fork") {
      console.log(`Skipping PR review: ${prCheck.reason}`);
      return;
    }
    console.error(`Automated PR review rejected: ${prCheck.reason}`);
    process.exitCode = 1;
    return;
  }

  const pr = prCheck.pullRequest;
  const maxFindings = parseBoundedInt(env.USEAGENT_MAX_REVIEW_FINDINGS, "max-review-findings", {
    defaultValue: DEFAULT_MAX_REVIEW_FINDINGS,
    min: 1,
    max: MAX_ALLOWED_REVIEW_FINDINGS,
  });
  const settleTimeoutMs = timeoutMs(env.USEAGENT_TIMEOUT_MINUTES);

  const github = createGitHubClient({
    apiUrl: required(env, "GITHUB_API_URL"),
    repository,
    token: required(env, "GITHUB_TOKEN"),
  });

  const [existingReviews, existingReviewComments] = await Promise.all([
    github.listPullRequestReviews(pr.number),
    github.listPullRequestReviewComments(pr.number),
  ]);

  if (isCommitAlreadyReviewed(pr.headSha, existingReviews, existingReviewComments)) {
    writeOutputs(env, { status: "skipped" });
    console.log(`Skipping PR review: commit ${pr.headSha} on PR #${pr.number} was already reviewed.`);
    return;
  }

  const apiKey = required(env, "USEAGENT_API_KEY");
  const files = await github.listPullRequestFiles(pr.number);
  const prompt = buildPrReviewPrompt(repository, pr, files, maxFindings, [apiKey, env.GITHUB_TOKEN]);

  const client = createFleetClient({
    apiKey,
    baseUrl: optional(env.USEAGENT_BASE_URL),
  });

  let dispatched: DispatchedRun;
  try {
    const task: FleetTask = {
      prompt,
      engine: optional(env.USEAGENT_ENGINE),
      model: optional(env.USEAGENT_MODEL),
      repos: [repository],
      idempotencyKey: scopedIdempotencyKey(env, "pr-review", [String(pr.number), pr.headSha]),
    };
    dispatched = await dispatchRun(client, task);
  } catch (error) {
    writeOutputs(env, { status: "not-started" });
    console.error(`UseAgent could not confirm that the PR review run started: ${reason(error)}`);
    process.exitCode = 1;
    return;
  }

  console.log(`Started UseAgent PR review run ${dispatched.runId} for PR #${pr.number} (${pr.headSha.slice(0, 7)}).`);
  writeOutputs(env, { "run-id": dispatched.runId, url: dispatched.url });

  let settled: SettledRun;
  try {
    settled = await awaitRunSettled(client, dispatched.runId, settleTimeoutMs);
  } catch (error) {
    writeOutputs(env, { status: "unknown" });
    console.error(`UseAgent PR review run result could not be confirmed: ${reason(error)}`);
    process.exitCode = 1;
    return;
  }

  writeOutputs(env, { status: settled.status });
  if (settled.status !== "completed") {
    console.error(`UseAgent PR review run finished with status ${settled.status}.`);
    process.exitCode = 1;
    return;
  }

  const parsed = parseReviewFindings(settled.answer, {
    files,
    existingComments: existingReviewComments,
    maxFindings,
  });

  await postPullRequestReview(github, pr, parsed, settled.url);
  console.log(
    `Posted UseAgent PR review on PR #${pr.number} (${parsed.findings.length} high-severity finding${parsed.findings.length === 1 ? "" : "s"}).`,
  );
}

async function runFixCiMode(env: Env, eventName: string): Promise<void> {
  if (!CI_EVENTS.has(eventName)) {
    writeOutputs(env, { status: "skipped" });
    console.log(`Automated CI repair only runs on workflow_run, check_suite, or check_run events (received ${eventName || "unknown"}).`);
    return;
  }

  const payload = eventPayload(env, true);
  const repository = validateRepositoryName(env.GITHUB_REPOSITORY);
  const repoCheck = validateEventRepository(repository, payload);
  if (!repoCheck.ok) {
    writeOutputs(env, { status: "skipped" });
    console.error(`Automated CI repair rejected: ${repoCheck.reason}`);
    process.exitCode = 1;
    return;
  }

  const extraction = extractCiFailure(eventName, payload, env.GITHUB_WORKFLOW);
  if (extraction.kind === "skip") {
    writeOutputs(env, { status: "skipped" });
    console.log(`Skipping CI repair: ${extraction.reason}`);
    return;
  }
  const failure = extraction.failure;

  // Fail closed on fork workflow_run events before reading any credentials or calling APIs.
  if (failure.eventKind === "workflow_run") {
    if (
      !failure.hasHeadRepoMetadata ||
      failure.headRepoIsFork ||
      !failure.headRepoFullName ||
      failure.headRepoFullName.toLowerCase() !== repository.toLowerCase()
    ) {
      writeOutputs(env, { status: "skipped" });
      console.log("Skipping CI repair: fork pull requests are not allowed.");
      return;
    }
  }

  if (failure.headBranch && repoCheck.defaultBranch && failure.headBranch === repoCheck.defaultBranch) {
    writeOutputs(env, { status: "skipped" });
    console.log(`Skipping CI repair: refusing to modify default branch ${repoCheck.defaultBranch}.`);
    return;
  }

  const maxAttempts = parseBoundedInt(env.USEAGENT_MAX_CI_FIX_ATTEMPTS, "max-ci-fix-attempts", {
    defaultValue: DEFAULT_MAX_CI_FIX_ATTEMPTS,
    min: 1,
    max: MAX_ALLOWED_CI_FIX_ATTEMPTS,
  });
  const settleTimeoutMs = timeoutMs(env.USEAGENT_TIMEOUT_MINUTES);

  const github = createGitHubClient({
    apiUrl: required(env, "GITHUB_API_URL"),
    repository,
    token: required(env, "GITHUB_TOKEN"),
  });

  let candidateNumbers = [...failure.pullRequestNumbers];
  if (candidateNumbers.length === 0) {
    const commitPrs = await github.listCommitPullRequests(failure.headSha);
    for (const raw of commitPrs) {
      const num = asPositiveInteger(asObject(raw)?.number);
      if (num !== null && !candidateNumbers.includes(num)) candidateNumbers.push(num);
    }
  }

  if (candidateNumbers.length === 0) {
    writeOutputs(env, { status: "skipped" });
    console.log(`Skipping CI repair: no pull request is associated with commit ${failure.headSha}.`);
    return;
  }

  const rawPr = await github.getPullRequest(candidateNumbers[0]!);
  const prCheck = validateSameRepoPullRequest(repository, rawPr, {
    defaultBranch: repoCheck.defaultBranch,
    requireOpen: true,
    disallowBaseBranchHead: true,
  });
  if (!prCheck.ok) {
    writeOutputs(env, { status: "skipped" });
    if (prCheck.kind === "unauthorized") {
      console.error(`Automated CI repair rejected: ${prCheck.reason}`);
      process.exitCode = 1;
      return;
    }
    console.log(`Skipping CI repair: ${prCheck.reason}`);
    return;
  }

  const pr = prCheck.pullRequest;
  if (pr.headSha !== failure.headSha) {
    writeOutputs(env, { status: "skipped" });
    console.log(
      `Skipping CI repair: PR #${pr.number} is now at ${pr.headSha.slice(0, 7)}, newer than failed commit ${failure.headSha.slice(0, 7)}.`,
    );
    return;
  }

  const existingComments = await github.listIssueComments(pr.number);
  if (hasDuplicateCiFix(existingComments, pr.headSha, failure.sourceId)) {
    writeOutputs(env, { status: "skipped" });
    console.log(`Skipping CI repair: ${failure.sourceId} for commit ${pr.headSha.slice(0, 7)} was already processed.`);
    return;
  }

  const attempts = countCiFixAttempts(existingComments, pr.headSha);
  const maxPrAttempts = Math.min(10, maxAttempts * 3);
  if (attempts.forSha >= maxAttempts || attempts.forPr >= maxPrAttempts) {
    writeOutputs(env, { status: "skipped" });
    console.log(
      `Skipping CI repair: attempt limit reached (${attempts.forSha}/${maxAttempts} for commit, ${attempts.forPr}/${maxPrAttempts} for PR #${pr.number}).`,
    );
    return;
  }

  const apiKey = required(env, "USEAGENT_API_KEY");
  const boundedLogs = await collectBoundedFailureLogs(github, failure, [apiKey, env.GITHUB_TOKEN]);
  const prompt = buildCiFixPrompt(repository, pr, failure, boundedLogs, [apiKey, env.GITHUB_TOKEN]);

  const client = createFleetClient({
    apiKey,
    baseUrl: optional(env.USEAGENT_BASE_URL),
  });

  let dispatched: DispatchedRun;
  try {
    const task: FleetTask = {
      prompt,
      engine: optional(env.USEAGENT_ENGINE),
      model: optional(env.USEAGENT_MODEL),
      repos: [repository],
      idempotencyKey: scopedIdempotencyKey(env, "fix-ci", [String(pr.number), pr.headSha, failure.sourceId]),
    };
    dispatched = await dispatchRun(client, task);
  } catch (error) {
    writeOutputs(env, { status: "not-started" });
    console.error(`UseAgent could not confirm that the CI repair run started: ${reason(error)}`);
    process.exitCode = 1;
    return;
  }

  console.log(`Started UseAgent CI repair run ${dispatched.runId} for PR #${pr.number} (${failure.sourceId}).`);
  writeOutputs(env, { "run-id": dispatched.runId, url: dispatched.url });

  let settled: SettledRun;
  try {
    settled = await awaitRunSettled(client, dispatched.runId, settleTimeoutMs);
  } catch (error) {
    writeOutputs(env, { status: "unknown" });
    try {
      await github.postIssueComment(
        pr.number,
        `UseAgent CI repair result could not be confirmed.\n\nReason: ${reason(error)}\n\nThe run may still be going.\n\nThread: ${dispatched.url}`,
      );
    } catch (commentError) {
      console.error(`Could not post the GitHub comment: ${reason(commentError)}`);
    }
    console.error(`UseAgent CI repair run result could not be confirmed: ${reason(error)}`);
    process.exitCode = 1;
    return;
  }

  writeOutputs(env, { status: settled.status });

  let commentFailed = false;
  try {
    await github.postIssueComment(
      pr.number,
      formatCiFixComment(settled.status, settled.answer, settled.url, pr.headSha, failure.sourceId),
    );
    console.log(`Posted the UseAgent CI repair result on pull request #${pr.number}.`);
  } catch (error) {
    commentFailed = true;
    console.error(`Could not post the GitHub comment: ${reason(error)}`);
  }

  if (actionShouldFail(settled.status, commentFailed)) process.exitCode = 1;
}

async function runPromptMode(env: Env, eventName: string): Promise<void> {
  const apiKey = required(env, "USEAGENT_API_KEY");
  const prompt = promptForRun(required(env, "USEAGENT_PROMPT"));
  const settleTimeoutMs = timeoutMs(env.USEAGENT_TIMEOUT_MINUTES);
  required(env, "GITHUB_OUTPUT");
  const payload = eventPayload(env);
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

export async function run(env: Env = process.env): Promise<void> {
  required(env, "GITHUB_OUTPUT");
  const eventName = env.GITHUB_EVENT_NAME?.trim() ?? "";
  const prReviewEnabled = parseBooleanFlag(env.USEAGENT_PR_REVIEW, "pr-review");
  const fixCiEnabled = parseBooleanFlag(env.USEAGENT_FIX_CI, "fix-ci");
  const hasPrompt = Boolean(optional(env.USEAGENT_PROMPT));

  if (prReviewEnabled && (eventName === "pull_request" || eventName === "pull_request_target" || (!fixCiEnabled && !hasPrompt))) {
    await runPrReviewMode(env, eventName);
    return;
  }

  if (fixCiEnabled && (CI_EVENTS.has(eventName) || !hasPrompt)) {
    await runFixCiMode(env, eventName);
    return;
  }

  if (!hasPrompt && OPT_IN_EVENTS.has(eventName)) {
    writeOutputs(env, { status: "skipped" });
    console.log(
      `Skipping ${eventName}: opt-in automation is disabled (enable pr-review or fix-ci, or provide a prompt).`,
    );
    return;
  }

  await runPromptMode(env, eventName);
}

if (import.meta.main) {
  try {
    await run();
  } catch (error) {
    console.error(`UseAgent action failed: ${reason(error)}`);
    process.exitCode = 1;
  }
}
