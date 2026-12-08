import { validateRepositoryName } from "./security";

export interface GitHubClientConfig {
  readonly apiUrl: string;
  readonly repository: string;
  readonly token: string;
  readonly fetch?: typeof globalThis.fetch;
}

export interface GitHubIssueComment {
  readonly id: number;
  readonly body: string;
  readonly user?: GitHubUser | null;
}

export interface GitHubUser {
  readonly login?: string;
  readonly type?: string | null;
}

export interface GitHubPullRequestReview {
  readonly id: number;
  readonly commit_id?: string | null;
  readonly body?: string | null;
  readonly user?: GitHubUser | null;
}

export interface GitHubPullRequestReviewComment {
  readonly id: number;
  readonly path: string;
  readonly line?: number | null;
  readonly original_line?: number | null;
  readonly body: string;
  readonly user?: GitHubUser | null;
}

export function isBotAuthor(user: GitHubUser | null | undefined): boolean {
  return user?.type?.toLowerCase() === "bot";
}

export interface GitHubPullRequestFile {
  readonly filename: string;
  readonly status: string;
  readonly additions: number;
  readonly deletions: number;
  readonly patch?: string;
}

export interface GitHubReviewCommentDraft {
  readonly path: string;
  readonly line: number;
  readonly side: "RIGHT";
  readonly body: string;
}

export interface GitHubWorkflowJob {
  readonly id: number;
  readonly name: string;
  readonly conclusion: string | null;
  readonly steps?: ReadonlyArray<{
    readonly name: string;
    readonly conclusion: string | null;
  }>;
}

export interface GitHubCheckRun {
  readonly id: number;
  readonly name: string;
  readonly conclusion: string | null;
  readonly output?: {
    readonly title?: string | null;
    readonly summary?: string | null;
    readonly text?: string | null;
  };
}

export interface GitHubClient {
  postIssueComment(issueNumber: number, body: string): Promise<void>;
  listIssueComments(issueNumber: number): Promise<readonly GitHubIssueComment[]>;
  listPullRequestReviews(pullNumber: number): Promise<readonly GitHubPullRequestReview[]>;
  listPullRequestReviewComments(pullNumber: number): Promise<readonly GitHubPullRequestReviewComment[]>;
  listPullRequestFiles(pullNumber: number): Promise<readonly GitHubPullRequestFile[]>;
  createPullRequestReview(
    pullNumber: number,
    review: {
      readonly commitId: string;
      readonly body: string;
      readonly comments: readonly GitHubReviewCommentDraft[];
    },
  ): Promise<void>;
  getPullRequest(pullNumber: number): Promise<unknown>;
  listCommitPullRequests(sha: string): Promise<readonly unknown[]>;
  listWorkflowRunJobs(runId: number): Promise<readonly GitHubWorkflowJob[]>;
  getJobLogs(jobId: number): Promise<string>;
  listCheckSuiteCheckRuns(checkSuiteId: number): Promise<readonly GitHubCheckRun[]>;
}

export function createGitHubClient(config: GitHubClientConfig): GitHubClient {
  const apiUrl = config.apiUrl.trim().replace(/\/+$/, "");
  if (!apiUrl) throw new Error("GITHUB_API_URL is required.");
  const repository = validateRepositoryName(config.repository);
  const token = config.token.trim();
  if (!token) throw new Error("GITHUB_TOKEN is required.");
  const fetcher = config.fetch ?? globalThis.fetch;

  function headers(hasBody: boolean): Record<string, string> {
    const result: Record<string, string> = {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "x-github-api-version": "2022-11-28",
    };
    if (hasBody) result["content-type"] = "application/json";
    return result;
  }

  async function requestJson<T>(
    path: string,
    init: { method?: string; body?: unknown; errorLabel: string },
  ): Promise<T> {
    const response = await fetcher(`${apiUrl}${path}`, {
      method: init.method ?? "GET",
      headers: headers(init.body !== undefined),
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    if (!response.ok) {
      throw new Error(`${init.errorLabel} failed with HTTP ${response.status}.`);
    }
    return (await response.json()) as T;
  }

  async function requestText(path: string, errorLabel: string): Promise<string> {
    const response = await fetcher(`${apiUrl}${path}`, {
      method: "GET",
      headers: headers(false),
    });
    if (!response.ok) {
      throw new Error(`${errorLabel} failed with HTTP ${response.status}.`);
    }
    return response.text();
  }

  return {
    async postIssueComment(issueNumber, body) {
      await requestJson(`/repos/${repository}/issues/${issueNumber}/comments`, {
        method: "POST",
        body: { body },
        errorLabel: "GitHub comment request",
      });
    },

    async listIssueComments(issueNumber) {
      return requestJson<GitHubIssueComment[]>(
        `/repos/${repository}/issues/${issueNumber}/comments?per_page=100`,
        { errorLabel: "GitHub list issue comments request" },
      );
    },

    async listPullRequestReviews(pullNumber) {
      return requestJson<GitHubPullRequestReview[]>(
        `/repos/${repository}/pulls/${pullNumber}/reviews?per_page=100`,
        { errorLabel: "GitHub list PR reviews request" },
      );
    },

    async listPullRequestReviewComments(pullNumber) {
      return requestJson<GitHubPullRequestReviewComment[]>(
        `/repos/${repository}/pulls/${pullNumber}/comments?per_page=100`,
        { errorLabel: "GitHub list PR review comments request" },
      );
    },

    async listPullRequestFiles(pullNumber) {
      return requestJson<GitHubPullRequestFile[]>(
        `/repos/${repository}/pulls/${pullNumber}/files?per_page=100`,
        { errorLabel: "GitHub list PR files request" },
      );
    },

    async createPullRequestReview(pullNumber, review) {
      await requestJson(`/repos/${repository}/pulls/${pullNumber}/reviews`, {
        method: "POST",
        body: {
          commit_id: review.commitId,
          event: "COMMENT",
          body: review.body,
          comments: review.comments,
        },
        errorLabel: "GitHub create PR review request",
      });
    },

    async getPullRequest(pullNumber) {
      return requestJson<unknown>(`/repos/${repository}/pulls/${pullNumber}`, {
        errorLabel: "GitHub get PR request",
      });
    },

    async listCommitPullRequests(sha) {
      return requestJson<unknown[]>(
        `/repos/${repository}/commits/${encodeURIComponent(sha)}/pulls`,
        { errorLabel: "GitHub list commit PRs request" },
      );
    },

    async listWorkflowRunJobs(runId) {
      const data = await requestJson<{ jobs?: GitHubWorkflowJob[] }>(
        `/repos/${repository}/actions/runs/${runId}/jobs?per_page=100`,
        { errorLabel: "GitHub list workflow jobs request" },
      );
      return Array.isArray(data.jobs) ? data.jobs : [];
    },

    async getJobLogs(jobId) {
      return requestText(
        `/repos/${repository}/actions/jobs/${jobId}/logs`,
        "GitHub get job logs request",
      );
    },

    async listCheckSuiteCheckRuns(checkSuiteId) {
      const data = await requestJson<{ check_runs?: GitHubCheckRun[] }>(
        `/repos/${repository}/check-suites/${checkSuiteId}/check-runs?per_page=100`,
        { errorLabel: "GitHub list check runs request" },
      );
      return Array.isArray(data.check_runs) ? data.check_runs : [];
    },
  };
}
