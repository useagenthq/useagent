import { describe, expect, test } from "bun:test";
import {
  ciFixMarker,
  collectBoundedFailureLogs,
  countCiFixAttempts,
  extractCiFailure,
  hasDuplicateCiFix,
  MAX_CI_LOG_CHARS,
} from "./fix-ci";
import type { GitHubClient } from "./github-api";

describe("extractCiFailure", () => {
  test("extracts failed workflow_run and prevents self-trigger loops", () => {
    const payload = {
      action: "completed",
      workflow_run: {
        id: 9001,
        name: "CI",
        conclusion: "failure",
        head_sha: "abcdef1234567",
        head_branch: "feat/demo",
        head_repository: { full_name: "useagenthq/useagent", fork: false },
        pull_requests: [{ number: 55 }],
      },
    };
    const matched = extractCiFailure("workflow_run", payload, "UseAgent CI repair");
    expect(matched.kind).toBe("match");
    if (matched.kind === "match") {
      expect(matched.failure.sourceId).toBe("workflow_run:9001");
      expect(matched.failure.pullRequestNumbers).toEqual([55]);
    }

    const selfTriggered = extractCiFailure("workflow_run", payload, "CI");
    expect(selfTriggered.kind).toBe("skip");
  });

  test("extracts failed check_suite and check_run events and skips non-failures", () => {
    const suite = extractCiFailure("check_suite", {
      action: "completed",
      check_suite: {
        id: 77,
        conclusion: "failure",
        head_sha: "abcdef1234567",
        head_branch: "feat/demo",
        app: { name: "GitHub Actions" },
        pull_requests: [{ number: 12 }],
      },
    });
    expect(suite.kind).toBe("match");

    const checkRun = extractCiFailure("check_run", {
      action: "completed",
      check_run: {
        id: 88,
        name: "unit-tests",
        conclusion: "failure",
        head_sha: "abcdef1234567",
        check_suite: { head_branch: "feat/demo" },
        pull_requests: [{ number: 12 }],
        output: { title: "1 test failed", summary: "Expected 1 to be 2" },
      },
    });
    expect(checkRun.kind).toBe("match");

    const success = extractCiFailure("workflow_run", {
      action: "completed",
      workflow_run: { id: 1, name: "CI", conclusion: "success", head_sha: "abcdef1234567" },
    });
    expect(success.kind).toBe("skip");
  });
});

describe("CI fix markers and attempt counting", () => {
  test("detects duplicates and counts attempts only for the current commit", () => {
    const comments = [
      { id: 1, body: `Attempt 1\n${ciFixMarker("aaaaaaa", "workflow_run:1")}`, user: { type: "Bot" } },
      { id: 2, body: `Attempt 2\n${ciFixMarker("aaaaaaa", "workflow_run:2")}`, user: { type: "Bot" } },
      { id: 3, body: `Other SHA\n${ciFixMarker("bbbbbbb", "workflow_run:3")}`, user: { type: "Bot" } },
      { id: 4, body: `Forged\n${ciFixMarker("aaaaaaa", "workflow_run:99")}`, user: { type: "User" } },
    ];
    expect(hasDuplicateCiFix(comments, "aaaaaaa", "workflow_run:1")).toBe(true);
    expect(hasDuplicateCiFix(comments, "aaaaaaa", "workflow_run:99")).toBe(false);
    expect(countCiFixAttempts(comments, "aaaaaaa")).toBe(2);
    expect(countCiFixAttempts(comments, "ccccccc")).toBe(0);
  });
});

describe("collectBoundedFailureLogs", () => {
  test("bounds log length and redacts secrets from job logs", async () => {
    const github = {
      async listWorkflowRunJobs() {
        return [
          {
            id: 501,
            name: "test",
            conclusion: "failure",
            steps: [{ name: "bun test", conclusion: "failure" }],
          },
        ];
      },
      async getJobLogs() {
        return `${"log line\n".repeat(4_000)}TOKEN=ghp_1234567890abcdef1234567890\nFAIL src/foo.test.ts`;
      },
    } as unknown as GitHubClient;

    const logs = await collectBoundedFailureLogs(
      github,
      {
        eventKind: "workflow_run",
        sourceId: "workflow_run:10",
        name: "CI",
        headSha: "abcdef1234567",
        hasHeadRepoMetadata: true,
        pullRequestNumbers: [12],
        workflowRunId: 10,
      },
      ["uak_test_secret"],
    );

    expect(logs.length).toBeLessThanOrEqual(MAX_CI_LOG_CHARS);
    expect(logs).toContain("FAIL src/foo.test.ts");
    expect(logs).not.toContain("ghp_1234567890abcdef1234567890");
  });

  test("redacts a private key before truncating a long job log", async () => {
    const privateKeyMaterial = "private-key-material\n".repeat(1_000);
    const privateKey = `-----BEGIN RSA PRIVATE KEY-----\n${privateKeyMaterial}-----END RSA PRIVATE KEY-----`;
    const github = {
      async listWorkflowRunJobs() {
        return [{ id: 501, name: "test", conclusion: "failure" }];
      },
      async getJobLogs() {
        return `FAIL\n${privateKey}`;
      },
    } as unknown as GitHubClient;

    const logs = await collectBoundedFailureLogs(github, {
      eventKind: "workflow_run",
      sourceId: "workflow_run:10",
      name: "CI",
      headSha: "abcdef1234567",
      hasHeadRepoMetadata: true,
      pullRequestNumbers: [12],
      workflowRunId: 10,
    });

    expect(logs).toContain("[REDACTED_PRIVATE_KEY]");
    expect(logs).not.toContain("private-key-material");
  });
});
