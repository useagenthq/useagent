// ---------------------------------------------------------------------------
// Read-only GitHub tool family: PR + issue visibility for sandboxed agents.
// The sandbox previously could clone a bound repo but had NO way to see its
// pull requests or issues, so agents improvised from `git log`. These tools
// close that gap: the trusted gateway calls api.github.com server-side with
// the org's App/PAT credential (never exposed to the sandbox) and returns
// bounded JSON summaries scoped to the RUN's bound repositories only.
// ---------------------------------------------------------------------------

const REPO_PROPERTY = {
  type: "string",
  description: "Bound repo (owner/name).",
} as const;

const STATE_PROPERTY = {
  type: "string",
  enum: ["open", "closed", "all"],
  description: "State filter (default open).",
} as const;

const LIMIT_PROPERTY = {
  type: "integer",
  minimum: 1,
  maximum: 50,
  description: "Max results (default 20, max 50).",
} as const;

export const GITHUB_TOOLS = [
  {
    name: "github_list_prs",
    description:
      "List pull requests for a bound GitHub repo (read-only, newest activity first).",
    inputSchema: {
      type: "object",
      properties: {
        repo: REPO_PROPERTY,
        state: STATE_PROPERTY,
        limit: LIMIT_PROPERTY,
      },
      required: ["repo"],
      additionalProperties: false,
    },
  },
  {
    name: "github_pr_detail",
    description:
      "Read one PR from a bound repo: metadata, files changed, checks, deployments, statuses, and preview links (read-only, bounded).",
    inputSchema: {
      type: "object",
      properties: {
        repo: REPO_PROPERTY,
        number: { type: "integer", minimum: 1, description: "PR number." },
      },
      required: ["repo", "number"],
      additionalProperties: false,
    },
  },
  {
    name: "github_list_issues",
    description:
      "List issues (excluding PRs) for a bound GitHub repo (read-only, newest activity first).",
    inputSchema: {
      type: "object",
      properties: {
        repo: REPO_PROPERTY,
        state: STATE_PROPERTY,
        limit: LIMIT_PROPERTY,
      },
      required: ["repo"],
      additionalProperties: false,
    },
  },
] as const;

export const GITHUB_TOOL_NAMES: ReadonlySet<string> = new Set(
  GITHUB_TOOLS.map((tool) => tool.name),
);
