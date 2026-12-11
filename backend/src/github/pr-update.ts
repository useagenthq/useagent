import {
  formatVerificationProofMarkdown,
  upsertVerificationProofInPullRequestBody,
} from "./verification-proof-format";
import type { VerificationProof } from "./verification-proof-types";

const DEFAULT_API_BASE_URL = "https://api.github.com";
const GITHUB_API_VERSION = "2022-11-28";
const FETCH_TIMEOUT_MS = 10_000;

type GithubFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface UpdatePullRequestProofInput {
  readonly repository: string;
  readonly pullRequestNumber: number;
  readonly verificationProof: VerificationProof;
  readonly publicBaseUrl?: string | null;
}

export interface UpdatePullRequestProofDependencies {
  readonly resolveToken: (repository: string) => Promise<string>;
  readonly fetch?: GithubFetch;
  readonly apiBaseUrl?: string;
  readonly assertLease?: () => Promise<void>;
}

export interface UpdatePullRequestProofResult {
  readonly pullRequestNumber: number;
  readonly pullRequestUrl: string;
  readonly body: string;
}

function parseRepository(value: string): { owner: string; name: string; fullName: string } {
  const trimmed = value.trim();
  const match = /^([^/\s]+)\/([^/\s]+)$/u.exec(trimmed);
  if (!match?.[1] || !match[2]) {
    throw new Error("repository is invalid");
  }
  return { owner: match[1], name: match[2], fullName: trimmed };
}

/** Update an existing GitHub pull request's description in place with the
 * latest verification proof, preserving the user-authored PR description and
 * replacing any previous proof block cleanly without duplicates. */
export async function updateGitHubPullRequestVerificationProof(
  input: UpdatePullRequestProofInput,
  dependencies: UpdatePullRequestProofDependencies,
): Promise<UpdatePullRequestProofResult> {
  const repo = parseRepository(input.repository);
  if (!Number.isSafeInteger(input.pullRequestNumber) || input.pullRequestNumber < 1) {
    throw new Error("pullRequestNumber is invalid");
  }
  const apiBaseUrl = new URL(dependencies.apiBaseUrl ?? DEFAULT_API_BASE_URL);
  if (
    apiBaseUrl.protocol !== "https:" &&
    !["127.0.0.1", "localhost"].includes(apiBaseUrl.hostname)
  ) {
    throw new Error("GitHub API base URL must use HTTPS");
  }
  const origin = apiBaseUrl.toString().replace(/\/$/u, "");
  const fetchImpl = dependencies.fetch ?? fetch;
  const token = await dependencies.resolveToken(repo.fullName);
  if (!token.trim()) {
    throw new Error("GitHub publication credential is unavailable");
  }

  const prPath = `${origin}/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/pulls/${input.pullRequestNumber}`;
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": GITHUB_API_VERSION,
    "User-Agent": "useagent",
    Authorization: `Bearer ${token}`,
  };

  async function timedFetch(url: string, init: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      return await fetchImpl(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  const getRes = await timedFetch(prPath, { method: "GET", headers });
  if (!getRes.ok) {
    throw new Error(`GitHub GET pull request failed: HTTP ${getRes.status}`);
  }
  const current = (await getRes.json()) as { body?: unknown; html_url?: unknown };
  const existingBody = typeof current.body === "string" ? current.body : "";
  const proofMarkdown = formatVerificationProofMarkdown(input.verificationProof, {
    publicBaseUrl: input.publicBaseUrl,
  });
  const nextBody = upsertVerificationProofInPullRequestBody(existingBody, proofMarkdown);

  await dependencies.assertLease?.();

  const patchRes = await timedFetch(prPath, {
    method: "PATCH",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ body: nextBody }),
  });
  if (!patchRes.ok) {
    throw new Error(`GitHub PATCH pull request failed: HTTP ${patchRes.status}`);
  }
  const updated = (await patchRes.json()) as { number?: unknown; html_url?: unknown; body?: unknown };
  const pullRequestUrl =
    typeof updated.html_url === "string"
      ? updated.html_url
      : typeof current.html_url === "string"
        ? current.html_url
        : `https://github.com/${repo.fullName}/pull/${input.pullRequestNumber}`;

  return {
    pullRequestNumber: input.pullRequestNumber,
    pullRequestUrl,
    body: typeof updated.body === "string" ? updated.body : nextBody,
  };
}
