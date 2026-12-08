import type {
  GitHubCheckRun,
  GitHubClient,
  GitHubIssueComment,
  GitHubWorkflowJob,
} from "./github-api";
import { isBotAuthor } from "./github-api";
import { commentBody } from "./helpers";
import {
  asNonEmptyString,
  asObject,
  asPositiveInteger,
  isGitSha,
  redactSensitiveText,
  type ValidatedSameRepoPullRequest,
} from "./security";
import type { SettledStatus } from "@useagent/agent-client/fleet";

export const DEFAULT_MAX_CI_FIX_ATTEMPTS = 2;
export const MAX_ALLOWED_CI_FIX_ATTEMPTS = 5;
export const MAX_CI_LOG_CHARS = 16_000;
export const MAX_FAILING_JOBS_TO_FETCH = 3;

export const CI_FIX_MARKER_PREFIX = "<!-- useagent-fix-ci:";

export function ciFixMarker(headSha: string, sourceId: string): string {
  return `${CI_FIX_MARKER_PREFIX}sha=${headSha}:source=${sourceId} -->`;
}

export function ciFixShaPrefix(headSha: string): string {
  return `${CI_FIX_MARKER_PREFIX}sha=${headSha}:`;
}

export function hasDuplicateCiFix(
  comments: readonly GitHubIssueComment[],
  headSha: string,
  sourceId: string,
): boolean {
  const marker = ciFixMarker(headSha, sourceId);
  return comments.some((comment) => isBotAuthor(comment.user) && comment.body.includes(marker));
}

export function countCiFixAttempts(
  comments: readonly GitHubIssueComment[],
  headSha: string,
): { readonly forSha: number; readonly forPr: number } {
  const shaPrefix = ciFixShaPrefix(headSha);
  let forSha = 0;
  let forPr = 0;
  for (const comment of comments) {
    if (!isBotAuthor(comment.user)) continue;
    if (comment.body.includes(CI_FIX_MARKER_PREFIX)) {
      forPr += 1;
      if (comment.body.includes(shaPrefix)) forSha += 1;
    }
  }
  return { forSha, forPr };
}

export interface CiFailureContext {
  readonly eventKind: "workflow_run" | "check_suite" | "check_run";
  readonly sourceId: string;
  readonly name: string;
  readonly headSha: string;
  readonly headBranch?: string;
  readonly headRepoFullName?: string;
  readonly headRepoIsFork?: boolean;
  readonly hasHeadRepoMetadata: boolean;
  readonly pullRequestNumbers: readonly number[];
  readonly workflowRunId?: number;
  readonly checkSuiteId?: number;
  readonly inlineSummary?: string;
}

export type CiFailureExtraction =
  | { readonly kind: "match"; readonly failure: CiFailureContext }
  | { readonly kind: "skip"; readonly reason: string };

function extractPrNumbers(rawList: unknown): number[] {
  if (!Array.isArray(rawList)) return [];
  const numbers: number[] = [];
  for (const item of rawList) {
    const num = asPositiveInteger(asObject(item)?.number);
    if (num !== null && !numbers.includes(num)) numbers.push(num);
  }
  return numbers;
}

export function extractCiFailure(
  eventName: string,
  payload: unknown,
  currentWorkflowName?: string,
): CiFailureExtraction {
  const root = asObject(payload);
  if (!root) return { kind: "skip", reason: "GitHub event payload is missing." };

  const action = asNonEmptyString(root.action)?.toLowerCase();
  if (action !== "completed") {
    return { kind: "skip", reason: `Ignoring ${eventName} action "${action ?? "unknown"}" (only completed failures trigger CI repair).` };
  }

  if (eventName === "workflow_run") {
    const run = asObject(root.workflow_run);
    if (!run) return { kind: "skip", reason: "workflow_run payload is missing." };
    const conclusion = asNonEmptyString(run.conclusion)?.toLowerCase();
    if (conclusion !== "failure") {
      return { kind: "skip", reason: `Workflow run conclusion is "${conclusion ?? "unknown"}", not failure.` };
    }
    const name = asNonEmptyString(run.name) ?? "Workflow run";
    if (currentWorkflowName && name.toLowerCase() === currentWorkflowName.trim().toLowerCase()) {
      return { kind: "skip", reason: `Skipping self-triggered workflow "${name}" to prevent loops.` };
    }
    const runId = asPositiveInteger(run.id);
    const headSha = asNonEmptyString(run.head_sha);
    if (runId === null || !headSha || !isGitSha(headSha)) {
      return { kind: "skip", reason: "workflow_run is missing a valid id or head_sha." };
    }
    const headRepo = asObject(run.head_repository);
    return {
      kind: "match",
      failure: {
        eventKind: "workflow_run",
        sourceId: `workflow_run:${runId}`,
        name,
        headSha,
        headBranch: asNonEmptyString(run.head_branch) ?? undefined,
        headRepoFullName: asNonEmptyString(headRepo?.full_name) ?? undefined,
        headRepoIsFork: headRepo?.fork === true,
        hasHeadRepoMetadata: headRepo !== null,
        pullRequestNumbers: extractPrNumbers(run.pull_requests),
        workflowRunId: runId,
      },
    };
  }

  if (eventName === "check_suite") {
    const suite = asObject(root.check_suite);
    if (!suite) return { kind: "skip", reason: "check_suite payload is missing." };
    const conclusion = asNonEmptyString(suite.conclusion)?.toLowerCase();
    if (conclusion !== "failure") {
      return { kind: "skip", reason: `Check suite conclusion is "${conclusion ?? "unknown"}", not failure.` };
    }
    const suiteId = asPositiveInteger(suite.id);
    const headSha = asNonEmptyString(suite.head_sha);
    if (suiteId === null || !headSha || !isGitSha(headSha)) {
      return { kind: "skip", reason: "check_suite is missing a valid id or head_sha." };
    }
    const appName = asNonEmptyString(asObject(suite.app)?.name) ?? "Check suite";
    return {
      kind: "match",
      failure: {
        eventKind: "check_suite",
        sourceId: `check_suite:${suiteId}`,
        name: appName,
        headSha,
        headBranch: asNonEmptyString(suite.head_branch) ?? undefined,
        hasHeadRepoMetadata: false,
        pullRequestNumbers: extractPrNumbers(suite.pull_requests),
        checkSuiteId: suiteId,
      },
    };
  }

  if (eventName === "check_run") {
    const checkRun = asObject(root.check_run);
    if (!checkRun) return { kind: "skip", reason: "check_run payload is missing." };
    const conclusion = asNonEmptyString(checkRun.conclusion)?.toLowerCase();
    if (conclusion !== "failure") {
      return { kind: "skip", reason: `Check run conclusion is "${conclusion ?? "unknown"}", not failure.` };
    }
    const checkRunId = asPositiveInteger(checkRun.id);
    const headSha = asNonEmptyString(checkRun.head_sha);
    if (checkRunId === null || !headSha || !isGitSha(headSha)) {
      return { kind: "skip", reason: "check_run is missing a valid id or head_sha." };
    }
    const name = asNonEmptyString(checkRun.name) ?? "Check run";
    const output = asObject(checkRun.output);
    const summaryParts = [
      asNonEmptyString(output?.title),
      asNonEmptyString(output?.summary),
      asNonEmptyString(output?.text),
    ].filter((part): part is string => Boolean(part));
    const suite = asObject(checkRun.check_suite);
    return {
      kind: "match",
      failure: {
        eventKind: "check_run",
        sourceId: `check_run:${checkRunId}`,
        name,
        headSha,
        headBranch: asNonEmptyString(suite?.head_branch) ?? undefined,
        hasHeadRepoMetadata: false,
        pullRequestNumbers: extractPrNumbers(checkRun.pull_requests),
        inlineSummary: summaryParts.join("\n\n") || undefined,
      },
    };
  }

  return { kind: "skip", reason: `Event "${eventName}" is not a supported CI failure event.` };
}

function truncateTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const note = "... (earlier log lines omitted)\n";
  return note + text.slice(text.length - Math.max(0, maxChars - note.length));
}

function formatCheckRunsSummary(runs: readonly GitHubCheckRun[]): string {
  const failing = runs.filter((run) => run.conclusion?.toLowerCase() === "failure");
  if (failing.length === 0) return "No failing check run details were returned by GitHub.";
  return failing
    .map((run) => {
      const parts = [`### Check: ${run.name}`];
      if (run.output?.title) parts.push(`Title: ${run.output.title}`);
      if (run.output?.summary) parts.push(run.output.summary);
      if (run.output?.text) parts.push(run.output.text);
      return parts.join("\n");
    })
    .join("\n\n");
}

function formatFailingJobsHeader(jobs: readonly GitHubWorkflowJob[]): string {
  return jobs
    .map((job) => {
      const failedSteps = (job.steps ?? [])
        .filter((step) => step.conclusion?.toLowerCase() === "failure")
        .map((step) => step.name);
      return failedSteps.length > 0
        ? `- ${job.name} (failed steps: ${failedSteps.join(", ")})`
        : `- ${job.name}`;
    })
    .join("\n");
}

export async function collectBoundedFailureLogs(
  github: GitHubClient,
  failure: CiFailureContext,
  knownSecrets: readonly (string | undefined)[] = [],
): Promise<string> {
  let rawLogs = "";

  if (failure.eventKind === "workflow_run" && failure.workflowRunId !== undefined) {
    try {
      const jobs = await github.listWorkflowRunJobs(failure.workflowRunId);
      const failingJobs = jobs.filter((job) => job.conclusion?.toLowerCase() === "failure");
      if (failingJobs.length === 0) {
        rawLogs = "No failing job details were returned for this workflow run.";
      } else {
        const sections: string[] = [
          "Failing jobs:",
          formatFailingJobsHeader(failingJobs),
        ];
        const perJobBudget = Math.floor(
          (MAX_CI_LOG_CHARS - 512) / Math.min(failingJobs.length, MAX_FAILING_JOBS_TO_FETCH),
        );
        for (const job of failingJobs.slice(0, MAX_FAILING_JOBS_TO_FETCH)) {
          try {
            const logText = await github.getJobLogs(job.id);
            const redactedLogText = redactSensitiveText(logText, knownSecrets);
            sections.push(
              `### Logs for job: ${job.name}\n\`\`\`text\n${truncateTail(redactedLogText, Math.max(1_000, perJobBudget))}\n\`\`\``,
            );
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            sections.push(`### Logs for job: ${job.name}\n(Could not fetch logs: ${message})`);
          }
        }
        rawLogs = sections.join("\n\n");
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      rawLogs = `Could not fetch workflow jobs: ${message}`;
    }
  } else if (failure.eventKind === "check_suite" && failure.checkSuiteId !== undefined) {
    try {
      const runs = await github.listCheckSuiteCheckRuns(failure.checkSuiteId);
      rawLogs = formatCheckRunsSummary(runs);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      rawLogs = `Could not fetch check runs: ${message}`;
    }
  } else if (failure.inlineSummary) {
    rawLogs = failure.inlineSummary;
  } else {
    rawLogs = `Check "${failure.name}" failed without inline log output.`;
  }

  const redacted = redactSensitiveText(rawLogs, knownSecrets);
  return truncateTail(redacted, MAX_CI_LOG_CHARS);
}

export function buildCiFixPrompt(
  repository: string,
  pr: ValidatedSameRepoPullRequest,
  failure: CiFailureContext,
  boundedLogs: string,
  knownSecrets: readonly (string | undefined)[] = [],
): string {
  return [
    `Fix the failing CI check on pull request #${pr.number} in ${repository}.`,
    `Pull request title: ${redactSensitiveText(pr.title, knownSecrets)}`,
    `Authorized head branch: ${pr.headRef}`,
    `Base branch: ${pr.baseRef}`,
    `Failing commit SHA: ${pr.headSha}`,
    `Failing check: ${failure.name} (${failure.sourceId})`,
    "",
    "Instructions:",
    "- Reproduce or diagnose the root cause of the CI failure on branch " + pr.headRef + ".",
    "- Make the minimal, targeted code change needed to fix the failing check.",
    "- Run the relevant tests or checks to verify your fix before committing.",
    `- Push your fix commit ONLY to the authorized pull request branch "${pr.headRef}" in "${repository}".`,
    `- NEVER push to "${pr.baseRef}", NEVER force-push, and NEVER modify unrelated files.`,
    "- Summarize the root cause, the fix committed, and the verification checks you ran.",
    "",
    "Bounded and redacted CI failure logs:",
    boundedLogs,
  ].join("\n");
}

export function formatCiFixComment(
  status: SettledStatus,
  summary: string,
  threadUrl: string,
  headSha: string,
  sourceId: string,
): string {
  const marker = `\n\n${ciFixMarker(headSha, sourceId)}`;
  const base = commentBody(status, summary, threadUrl);
  const combined = `${base}${marker}`;
  if (combined.length < 65_536) return combined;
  const trimmedSummary = summary.slice(0, Math.max(0, summary.length - (combined.length - 65_535) - 64));
  return `${commentBody(status, trimmedSummary, threadUrl)}${marker}`;
}
