import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ciFixMarker } from "./fix-ci";
import { findingFingerprint, findingMarker, reviewShaMarker } from "./pr-review";

interface RecordedRequest {
  readonly path: string;
  readonly method: string;
  readonly body: unknown;
  readonly authorization: string | null;
  readonly idempotencyKey: string | null;
}

interface AutomationScenario {
  readonly eventName: string;
  readonly event: unknown;
  readonly env?: Record<string, string>;
  readonly summary?: string;
  readonly runStatus?: "completed" | "failed";
  readonly existingReviews?: Array<{
    id: number;
    commit_id?: string;
    body?: string;
    user?: { type: string };
  }>;
  readonly existingReviewComments?: Array<{
    id: number;
    path: string;
    line?: number;
    body: string;
    user?: { type: string };
  }>;
  readonly existingIssueComments?: Array<{ id: number; body: string; user?: { type: string } }>;
  readonly prFiles?: Array<{ filename: string; status: string; additions: number; deletions: number; patch?: string }>;
  readonly pullRequest?: Record<string, unknown>;
  readonly commitPullRequests?: Array<Record<string, unknown>>;
  readonly workflowJobs?: Array<{ id: number; name: string; conclusion: string; steps?: Array<{ name: string; conclusion: string }> }>;
  readonly jobLogs?: Record<number, string>;
}

const actionDir = resolve(import.meta.dir, "..");
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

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

function sameRepoPullRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number: 42,
    title: "Add token validation",
    body: "Validates incoming tokens.",
    state: "open",
    head: {
      sha: "1111111222222233333334444444555555566666",
      ref: "feat/token-validation",
      repo: { full_name: "useagenthq/useagent", fork: false },
    },
    base: {
      ref: "main",
      repo: { full_name: "useagenthq/useagent" },
    },
    ...overrides,
  };
}

function runRow(status: "completed" | "failed", summary: string): Record<string, unknown> {
  return {
    id: "run_99",
    org_id: "org-1",
    user_id: "user-1",
    prompt: "automated",
    model: "openai/gpt-5.6",
    engine: "codex",
    status,
    summary,
    duration_ms: 20,
    parent_run_id: null,
    child_session: false,
    thread_id: "run_99",
    engine_session_id: null,
    sandbox_id: null,
    repo: null,
    repos: ["useagenthq/useagent"],
    repo_specs: [],
    resolved_resources: [],
    memory_scope: "org",
    skill_id: null,
    skill_version: null,
    skill_content_hash: null,
    uploads: [],
    created_at: "2026-12-08T00:00:00.000Z",
    updated_at: "2026-12-08T00:00:01.000Z",
    steps: [],
  };
}

async function executeAction(scenario: AutomationScenario): Promise<{
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly outputs: Record<string, string>;
  readonly requests: readonly RecordedRequest[];
}> {
  const requests: RecordedRequest[] = [];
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
        return Response.json({ id: "run_99", status: "queued" }, { status: 201 });
      }
      if (url.pathname === "/api/runs/run_99" && url.search === "?thread=1") {
        return Response.json({
          thread: [runRow(scenario.runStatus ?? "completed", scenario.summary ?? "")],
        });
      }
      if (url.pathname === "/repos/useagenthq/useagent/pulls/42/reviews" && request.method === "GET") {
        return Response.json(scenario.existingReviews ?? []);
      }
      if (url.pathname === "/repos/useagenthq/useagent/pulls/42/comments" && request.method === "GET") {
        return Response.json(scenario.existingReviewComments ?? []);
      }
      if (url.pathname === "/repos/useagenthq/useagent/pulls/42/files" && request.method === "GET") {
        return Response.json(
          scenario.prFiles ?? [
            {
              filename: "src/auth.ts",
              status: "modified",
              additions: 3,
              deletions: 0,
              patch: "@@ -10,1 +10,4 @@\n const a = 1;\n+const token = req.query.token;\n+if (!token) return;\n+eval(token);",
            },
          ],
        );
      }
      if (url.pathname === "/repos/useagenthq/useagent/pulls/42/reviews" && request.method === "POST") {
        return Response.json({ id: 500 }, { status: 200 });
      }
      if (url.pathname === "/repos/useagenthq/useagent/pulls/42" && request.method === "GET") {
        return Response.json(scenario.pullRequest ?? sameRepoPullRequest());
      }
      if (url.pathname.startsWith("/repos/useagenthq/useagent/commits/") && url.pathname.endsWith("/pulls")) {
        return Response.json(scenario.commitPullRequests ?? []);
      }
      if (url.pathname === "/repos/useagenthq/useagent/issues/42/comments" && request.method === "GET") {
        return Response.json(scenario.existingIssueComments ?? []);
      }
      if (url.pathname === "/repos/useagenthq/useagent/issues/42/comments" && request.method === "POST") {
        return Response.json({ id: 700 }, { status: 201 });
      }
      if (url.pathname === "/repos/useagenthq/useagent/actions/runs/9001/jobs" && request.method === "GET") {
        return Response.json({
          jobs: scenario.workflowJobs ?? [
            {
              id: 501,
              name: "test",
              conclusion: "failure",
              steps: [{ name: "Run tests", conclusion: "failure" }],
            },
          ],
        });
      }
      if (url.pathname === "/repos/useagenthq/useagent/actions/jobs/501/logs" && request.method === "GET") {
        return new Response(
          scenario.jobLogs?.[501] ?? "FAIL src/auth.test.ts\nExpected 200, received 500\nGITHUB_TOKEN=ghp_1234567890abcdef1234567890",
          { status: 200 },
        );
      }

      return Response.json({ message: `unhandled ${request.method} ${url.pathname}` }, { status: 404 });
    },
  });

  const temp = mkdtempSync(join(tmpdir(), "useagent-automation-test-"));
  tempDirs.push(temp);
  const outputPath = join(temp, "output.txt");
  const eventPath = join(temp, "event.json");
  writeFileSync(eventPath, JSON.stringify(scenario.event));

  const child = Bun.spawn([process.execPath, "run", "src/main.ts"], {
    cwd: actionDir,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      USEAGENT_API_KEY: "uak_test_secret",
      USEAGENT_PROMPT: "",
      USEAGENT_PR_REVIEW: "false",
      USEAGENT_FIX_CI: "false",
      USEAGENT_BASE_URL: server.url.origin,
      GITHUB_TOKEN: "github_test_token",
      GITHUB_API_URL: server.url.origin,
      GITHUB_REPOSITORY: "useagenthq/useagent",
      GITHUB_RUN_ID: "55555",
      GITHUB_RUN_ATTEMPT: "1",
      GITHUB_JOB: "automation",
      GITHUB_WORKFLOW: "UseAgent CI repair",
      GITHUB_EVENT_NAME: scenario.eventName,
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_OUTPUT: outputPath,
      ...scenario.env,
    },
  });

  try {
    const exitCode = await child.exited;
    const [stdout, stderr] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    const output = existsSync(outputPath) ? readFileSync(outputPath, "utf8") : "";
    return { exitCode, stdout, stderr, outputs: outputValues(output), requests };
  } finally {
    server.stop(true);
  }
}

describe("Automated PR review", () => {
  test("1. new PR (opened) runs review and posts only high-severity findings with file and line", async () => {
    const summary = JSON.stringify({
      summary: "Found one high-severity injection bug.",
      findings: [
        {
          severity: "high",
          path: "src/auth.ts",
          line: 13,
          title: "Arbitrary code execution",
          body: "Do not pass untrusted query parameters to eval().",
        },
        {
          severity: "low",
          path: "src/auth.ts",
          line: 11,
          title: "Nit",
          body: "Prefer descriptive variable name.",
        },
      ],
    });

    const result = await executeAction({
      eventName: "pull_request",
      event: {
        action: "opened",
        repository: { full_name: "useagenthq/useagent", default_branch: "main" },
        pull_request: sameRepoPullRequest(),
      },
      env: { USEAGENT_PR_REVIEW: "true" },
      summary,
    });

    expect(result.exitCode).toBe(0);
    expect(result.outputs.status).toBe("completed");
    expect(result.outputs["run-id"]).toBe("run_99");

    const dispatch = result.requests.find((r) => r.path === "/api/runs" && r.method === "POST");
    expect(dispatch).toBeDefined();
    expect((dispatch!.body as { repos?: string[] }).repos).toEqual(["useagenthq/useagent"]);

    const reviewPost = result.requests.find(
      (r) => r.path === "/repos/useagenthq/useagent/pulls/42/reviews" && r.method === "POST",
    );
    expect(reviewPost).toBeDefined();
    const reviewBody = reviewPost!.body as {
      commit_id: string;
      event: string;
      body: string;
      comments: Array<{ path: string; line: number; side: string; body: string }>;
    };
    expect(reviewBody.commit_id).toBe("1111111222222233333334444444555555566666");
    expect(reviewBody.event).toBe("COMMENT");
    expect(reviewBody.body).toContain(reviewShaMarker("1111111222222233333334444444555555566666"));
    expect(reviewBody.comments).toHaveLength(1);
    expect(reviewBody.comments[0]).toMatchObject({
      path: "src/auth.ts",
      line: 13,
      side: "RIGHT",
    });
    expect(reviewBody.comments[0]!.body).toContain("Arbitrary code execution");
  });

  test("2. updated PR (synchronize) reviews new commit SHA and avoids duplicate inline findings", async () => {
    const newSha = "2222222333333344444445555555666666677777";
    const existingFp = findingFingerprint(
      "src/auth.ts",
      13,
      "Arbitrary code execution",
      "Do not pass untrusted query parameters to eval().",
    );

    const summary = JSON.stringify({
      summary: "Found one new high-severity issue.",
      findings: [
        {
          severity: "high",
          path: "src/auth.ts",
          line: 13,
          title: "Arbitrary code execution",
          body: "Do not pass untrusted query parameters to eval().",
        },
        {
          severity: "high",
          path: "src/auth.ts",
          line: 11,
          title: "Token in URL query",
          body: "Pass tokens in Authorization header instead of URL query.",
        },
      ],
    });

    const result = await executeAction({
      eventName: "pull_request",
      event: {
        action: "synchronize",
        repository: { full_name: "useagenthq/useagent", default_branch: "main" },
        pull_request: sameRepoPullRequest({
          head: {
            sha: newSha,
            ref: "feat/token-validation",
            repo: { full_name: "useagenthq/useagent", fork: false },
          },
        }),
      },
      env: { USEAGENT_PR_REVIEW: "true" },
      summary,
      existingReviews: [
        {
          id: 1,
          commit_id: "1111111222222233333334444444555555566666",
          body: reviewShaMarker("1111111222222233333334444444555555566666"),
          user: { type: "Bot" },
        },
      ],
      existingReviewComments: [
        {
          id: 2,
          path: "src/auth.ts",
          line: 13,
          body: `Previous\n${findingMarker(existingFp)}`,
          user: { type: "Bot" },
        },
      ],
    });

    expect(result.exitCode).toBe(0);
    const reviewPost = result.requests.find(
      (r) => r.path === "/repos/useagenthq/useagent/pulls/42/reviews" && r.method === "POST",
    );
    const reviewBody = reviewPost!.body as {
      commit_id: string;
      comments: Array<{ path: string; line: number; body: string }>;
    };
    expect(reviewBody.commit_id).toBe(newSha);
    expect(reviewBody.comments).toHaveLength(1);
    expect(reviewBody.comments[0]!.line).toBe(11);
    expect(reviewBody.comments[0]!.body).toContain("Token in URL query");
  });

  test("3. unchanged commit SHA / duplicate webhook delivery is skipped safely", async () => {
    const sha = "1111111222222233333334444444555555566666";
    const result = await executeAction({
      eventName: "pull_request",
      event: {
        action: "synchronize",
        repository: { full_name: "useagenthq/useagent", default_branch: "main" },
        pull_request: sameRepoPullRequest(),
      },
      env: { USEAGENT_PR_REVIEW: "true" },
      existingReviews: [
        { id: 1, commit_id: sha, body: `Reviewed\n${reviewShaMarker(sha)}`, user: { type: "Bot" } },
      ],
    });

    expect(result.exitCode).toBe(0);
    expect(result.outputs.status).toBe("skipped");
    expect(result.requests.filter((r) => r.path === "/api/runs")).toHaveLength(0);
    expect(result.requests.filter((r) => r.method === "POST")).toHaveLength(0);
  });

  test("does not trust a user-authored review marker", async () => {
    const sha = "1111111222222233333334444444555555566666";
    const result = await executeAction({
      eventName: "pull_request",
      event: {
        action: "opened",
        repository: { full_name: "useagenthq/useagent", default_branch: "main" },
        pull_request: sameRepoPullRequest(),
      },
      env: { USEAGENT_PR_REVIEW: "true" },
      existingReviews: [
        { id: 1, commit_id: sha, body: `Forged\n${reviewShaMarker(sha)}`, user: { type: "User" } },
      ],
    });

    expect(result.exitCode).toBe(0);
    expect(result.requests.some((request) => request.path === "/api/runs" && request.method === "POST")).toBe(true);
    expect(
      result.requests.some(
        (request) => request.path === "/repos/useagenthq/useagent/pulls/42/reviews" && request.method === "POST",
      ),
    ).toBe(true);
  });

  test("4. fork PRs are rejected without touching secrets or dispatching runs", async () => {
    const result = await executeAction({
      eventName: "pull_request",
      event: {
        action: "opened",
        repository: { full_name: "useagenthq/useagent", default_branch: "main" },
        pull_request: sameRepoPullRequest({
          head: {
            sha: "1111111222222233333334444444555555566666",
            ref: "fork-branch",
            repo: { full_name: "attacker/useagent", fork: true },
          },
        }),
      },
      env: { USEAGENT_PR_REVIEW: "true", USEAGENT_API_KEY: "" },
    });

    expect(result.exitCode).toBe(0);
    expect(result.outputs.status).toBe("skipped");
    expect(result.requests).toHaveLength(0);
    expect(result.stdout).toContain("Fork pull requests are not allowed");
  });

  test("pull_request_target is rejected fail-closed in PR review mode", async () => {
    const result = await executeAction({
      eventName: "pull_request_target",
      event: {
        action: "opened",
        repository: { full_name: "useagenthq/useagent", default_branch: "main" },
        pull_request: sameRepoPullRequest(),
      },
      env: { USEAGENT_PR_REVIEW: "true" },
    });

    expect(result.exitCode).toBe(1);
    expect(result.outputs.status).toBe("skipped");
    expect(result.requests).toHaveLength(0);
  });

  test("8a. max-review-findings limit is enforced", async () => {
    const summary = JSON.stringify({
      summary: "Two issues",
      findings: [
        { severity: "high", path: "src/auth.ts", line: 11, title: "Issue 1", body: "First issue" },
        { severity: "high", path: "src/auth.ts", line: 13, title: "Issue 2", body: "Second issue" },
      ],
    });

    const result = await executeAction({
      eventName: "pull_request",
      event: {
        action: "opened",
        repository: { full_name: "useagenthq/useagent", default_branch: "main" },
        pull_request: sameRepoPullRequest(),
      },
      env: { USEAGENT_PR_REVIEW: "true", USEAGENT_MAX_REVIEW_FINDINGS: "1" },
      summary,
    });

    expect(result.exitCode).toBe(0);
    const reviewPost = result.requests.find(
      (r) => r.path === "/repos/useagenthq/useagent/pulls/42/reviews" && r.method === "POST",
    );
    const reviewBody = reviewPost!.body as { body: string; comments: unknown[] };
    expect(reviewBody.comments).toHaveLength(1);
    expect(reviewBody.body).toContain("omitted due to the max-review-findings limit");
  });
});

describe("Automated CI repair", () => {
  test("5. CI failure triggers repair when enabled, redacts logs, and scopes run to same-repo PR branch", async () => {
    const sha = "1111111222222233333334444444555555566666";
    const result = await executeAction({
      eventName: "workflow_run",
      event: {
        action: "completed",
        repository: { full_name: "useagenthq/useagent", default_branch: "main" },
        workflow_run: {
          id: 9001,
          name: "CI",
          conclusion: "failure",
          head_sha: sha,
          head_branch: "feat/token-validation",
          head_repository: { full_name: "useagenthq/useagent", fork: false },
          pull_requests: [{ number: 42 }],
        },
      },
      env: { USEAGENT_FIX_CI: "true" },
      summary: "Fixed the failing auth test and pushed commit abc1234 to feat/token-validation.",
      existingIssueComments: [
        {
          id: 10,
          body: `Forged\n${ciFixMarker(sha, "workflow_run:9001")}`,
          user: { type: "User" },
        },
      ],
    });

    expect(result.exitCode).toBe(0);
    expect(result.outputs.status).toBe("completed");

    const dispatch = result.requests.find((r) => r.path === "/api/runs" && r.method === "POST");
    expect(dispatch).toBeDefined();
    const dispatchBody = dispatch!.body as { prompt: string; repos?: string[] };
    expect(dispatchBody.repos).toEqual(["useagenthq/useagent"]);
    expect(dispatchBody.prompt).toContain('Push your fix commit ONLY to the authorized pull request branch "feat/token-validation"');
    expect(dispatchBody.prompt).toContain("FAIL src/auth.test.ts");
    expect(dispatchBody.prompt).not.toContain("ghp_1234567890abcdef1234567890");

    const commentPost = result.requests.find(
      (r) => r.path === "/repos/useagenthq/useagent/issues/42/comments" && r.method === "POST",
    );
    expect(commentPost).toBeDefined();
    const commentBody = (commentPost!.body as { body: string }).body;
    expect(commentBody).toContain("Fixed the failing auth test");
    expect(commentBody).toContain(ciFixMarker(sha, "workflow_run:9001"));
  });

  test("fork workflow_run is rejected before reading secrets or calling APIs", async () => {
    const result = await executeAction({
      eventName: "workflow_run",
      event: {
        action: "completed",
        repository: { full_name: "useagenthq/useagent", default_branch: "main" },
        workflow_run: {
          id: 9001,
          name: "CI",
          conclusion: "failure",
          head_sha: "1111111222222233333334444444555555566666",
          head_branch: "fork-branch",
          head_repository: { full_name: "attacker/useagent", fork: true },
          pull_requests: [{ number: 42 }],
        },
      },
      env: { USEAGENT_FIX_CI: "true", USEAGENT_API_KEY: "" },
    });

    expect(result.exitCode).toBe(0);
    expect(result.outputs.status).toBe("skipped");
    expect(result.requests).toHaveLength(0);
  });

  test("8b. max-ci-fix-attempts limit prevents infinite repair loops", async () => {
    const sha = "1111111222222233333334444444555555566666";
    const result = await executeAction({
      eventName: "workflow_run",
      event: {
        action: "completed",
        repository: { full_name: "useagenthq/useagent", default_branch: "main" },
        workflow_run: {
          id: 9002,
          name: "CI",
          conclusion: "failure",
          head_sha: sha,
          head_branch: "feat/token-validation",
          head_repository: { full_name: "useagenthq/useagent", fork: false },
          pull_requests: [{ number: 42 }],
        },
      },
      env: { USEAGENT_FIX_CI: "true", USEAGENT_MAX_CI_FIX_ATTEMPTS: "1" },
      existingIssueComments: [
        { id: 1, body: `Previous attempt\n${ciFixMarker(sha, "workflow_run:9001")}`, user: { type: "Bot" } },
      ],
    });

    expect(result.exitCode).toBe(0);
    expect(result.outputs.status).toBe("skipped");
    expect(result.requests.filter((r) => r.path === "/api/runs")).toHaveLength(0);
    expect(result.stdout).toContain("attempt limit reached");
  });
});

describe("Opt-in and fail-closed repository validation", () => {
  test("6. disabled opt-in integrations do nothing on PR and CI events", async () => {
    const prResult = await executeAction({
      eventName: "pull_request",
      event: {
        action: "opened",
        repository: { full_name: "useagenthq/useagent", default_branch: "main" },
        pull_request: sameRepoPullRequest(),
      },
      env: { USEAGENT_API_KEY: "" },
    });
    expect(prResult.exitCode).toBe(0);
    expect(prResult.outputs.status).toBe("skipped");
    expect(prResult.requests).toHaveLength(0);

    const ciResult = await executeAction({
      eventName: "workflow_run",
      event: {
        action: "completed",
        repository: { full_name: "useagenthq/useagent", default_branch: "main" },
        workflow_run: { id: 9001, name: "CI", conclusion: "failure", head_sha: "11111112222222" },
      },
      env: { USEAGENT_API_KEY: "" },
    });
    expect(ciResult.exitCode).toBe(0);
    expect(ciResult.outputs.status).toBe("skipped");
    expect(ciResult.requests).toHaveLength(0);
  });

  test("7. unauthorized repository access or missing repo identity fails closed", async () => {
    const mismatched = await executeAction({
      eventName: "pull_request",
      event: {
        action: "opened",
        repository: { full_name: "other-org/other-repo", default_branch: "main" },
        pull_request: sameRepoPullRequest(),
      },
      env: { USEAGENT_PR_REVIEW: "true" },
    });
    expect(mismatched.exitCode).toBe(1);
    expect(mismatched.outputs.status).toBe("skipped");
    expect(mismatched.requests).toHaveLength(0);

    const missingRepo = await executeAction({
      eventName: "workflow_run",
      event: {
        action: "completed",
        workflow_run: { id: 9001, name: "CI", conclusion: "failure", head_sha: "11111112222222" },
      },
      env: { USEAGENT_FIX_CI: "true" },
    });
    expect(missingRepo.exitCode).toBe(1);
    expect(missingRepo.outputs.status).toBe("skipped");
    expect(missingRepo.requests).toHaveLength(0);
  });
});
