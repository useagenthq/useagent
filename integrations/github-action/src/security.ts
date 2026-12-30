export type JsonObject = Record<string, unknown>;

export function asObject(value: unknown): JsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : null;
}

export function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

export function asPositiveInteger(value: unknown): number | null {
  return Number.isInteger(value) && (value as number) > 0 ? (value as number) : null;
}

export function isGitSha(value: string): boolean {
  return /^[0-9a-f]{7,64}$/i.test(value);
}

export function validateRepositoryName(value: string | undefined): string {
  const repository = value?.trim() ?? "";
  if (!/^[^/\s]+\/[^/\s]+$/.test(repository)) {
    throw new Error("GITHUB_REPOSITORY must be owner/name.");
  }
  return repository;
}

export function parseBooleanFlag(value: string | undefined, name: string): boolean {
  const normalized = value?.trim().toLowerCase() ?? "";
  if (!normalized || normalized === "false") return false;
  if (normalized === "true") return true;
  throw new Error(`${name} must be "true" or "false".`);
}

export function parseBoundedInt(
  value: string | undefined,
  name: string,
  options: { readonly defaultValue: number; readonly min: number; readonly max: number },
): number {
  const raw = value?.trim() ?? "";
  if (!raw) return options.defaultValue;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < options.min || parsed > options.max) {
    throw new Error(`${name} must be an integer between ${options.min} and ${options.max}.`);
  }
  return parsed;
}

export type EventRepoCheck =
  | { readonly ok: true; readonly fullName: string; readonly defaultBranch?: string }
  | { readonly ok: false; readonly reason: string };

/** Fail-closed verification that the webhook payload belongs to GITHUB_REPOSITORY. */
export function validateEventRepository(repository: string, payload: unknown): EventRepoCheck {
  const root = asObject(payload);
  if (!root) {
    return { ok: false, reason: "GitHub event payload is missing or invalid." };
  }
  const repoObj = asObject(root.repository);
  const fullName = asNonEmptyString(repoObj?.full_name);
  if (!fullName) {
    return { ok: false, reason: "Event payload is missing repository.full_name." };
  }
  if (fullName.toLowerCase() !== repository.toLowerCase()) {
    return {
      ok: false,
      reason: `Event repository ${fullName} does not match GITHUB_REPOSITORY ${repository}.`,
    };
  }
  const defaultBranch = asNonEmptyString(repoObj?.default_branch) ?? undefined;
  return { ok: true, fullName, defaultBranch };
}

export interface ValidatedSameRepoPullRequest {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly headSha: string;
  readonly headRef: string;
  readonly baseRef: string;
  readonly headRepoFullName: string;
  readonly baseRepoFullName: string;
  readonly state: string;
}

export type PullRequestValidationResult =
  | { readonly ok: true; readonly pullRequest: ValidatedSameRepoPullRequest }
  | {
      readonly ok: false;
      readonly kind: "fork" | "unauthorized" | "protected-branch" | "ineligible";
      readonly reason: string;
    };

/**
 * Validate that a pull request belongs to the same repository and does not originate
 * from a fork. Fails closed if repository metadata is missing or mismatched.
 */
export function validateSameRepoPullRequest(
  repository: string,
  rawPr: unknown,
  options: {
    readonly defaultBranch?: string;
    readonly requireOpen?: boolean;
    readonly disallowBaseBranchHead?: boolean;
  } = {},
): PullRequestValidationResult {
  const pr = asObject(rawPr);
  if (!pr) {
    return { ok: false, kind: "unauthorized", reason: "Pull request payload is missing." };
  }

  const number = asPositiveInteger(pr.number);
  if (number === null) {
    return { ok: false, kind: "unauthorized", reason: "Pull request number is missing or invalid." };
  }

  const head = asObject(pr.head);
  const base = asObject(pr.base);
  const headSha = asNonEmptyString(head?.sha);
  const headRef = asNonEmptyString(head?.ref);
  const baseRef = asNonEmptyString(base?.ref);

  if (!headSha || !isGitSha(headSha) || !headRef || !baseRef) {
    return {
      ok: false,
      kind: "unauthorized",
      reason: "Pull request head or base branch metadata is missing.",
    };
  }

  const baseRepo = asObject(base?.repo);
  const baseRepoFullName = asNonEmptyString(baseRepo?.full_name);
  if (!baseRepoFullName) {
    return {
      ok: false,
      kind: "unauthorized",
      reason: "Pull request base repository metadata is missing.",
    };
  }
  if (baseRepoFullName.toLowerCase() !== repository.toLowerCase()) {
    return {
      ok: false,
      kind: "unauthorized",
      reason: `Pull request base repository ${baseRepoFullName} does not match ${repository}.`,
    };
  }

  const headRepo = asObject(head?.repo);
  const headRepoFullName = asNonEmptyString(headRepo?.full_name);
  if (!headRepo || !headRepoFullName) {
    return {
      ok: false,
      kind: "fork",
      reason: "Pull request head repository is missing; treating as an untrusted fork.",
    };
  }

  if (
    headRepo.fork === true ||
    headRepoFullName.toLowerCase() !== baseRepoFullName.toLowerCase() ||
    headRepoFullName.toLowerCase() !== repository.toLowerCase()
  ) {
    return {
      ok: false,
      kind: "fork",
      reason: `Fork pull requests are not allowed (${headRepoFullName} -> ${baseRepoFullName}).`,
    };
  }

  const state = asNonEmptyString(pr.state)?.toLowerCase() ?? "open";
  if (options.requireOpen && state !== "open") {
    return {
      ok: false,
      kind: "ineligible",
      reason: `Pull request #${number} is ${state}, not open.`,
    };
  }

  if (options.disallowBaseBranchHead) {
    if (headRef === baseRef) {
      return {
        ok: false,
        kind: "protected-branch",
        reason: `Refusing to push fixes to base branch ${baseRef}.`,
      };
    }
    if (options.defaultBranch && headRef === options.defaultBranch) {
      return {
        ok: false,
        kind: "protected-branch",
        reason: `Refusing to push fixes to default branch ${options.defaultBranch}.`,
      };
    }
  }

  return {
    ok: true,
    pullRequest: {
      number,
      title: asNonEmptyString(pr.title) ?? `Pull request #${number}`,
      body: typeof pr.body === "string" ? pr.body : "",
      headSha,
      headRef,
      baseRef,
      headRepoFullName,
      baseRepoFullName,
      state,
    },
  };
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{16,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\buak_[A-Za-z0-9_-]{8,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /(authorization\s*[:=]\s*(?:bearer|basic)\s+)[^\s"'`]+/gi,
  /(\b[A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|PRIVATE_KEY)[A-Z0-9_]*\s*[:=]\s*["']?)([^\s"'`,;]{6,})(["']?)/gi,
];

/** Redact secrets and credentials before embedding logs or diffs into prompts. */
export function redactSensitiveText(
  text: string,
  knownSecrets: readonly (string | undefined)[] = [],
): string {
  let result = text;
  for (const secret of knownSecrets) {
    const value = secret?.trim();
    if (value && value.length >= 6) {
      result = result.split(value).join("[REDACTED]");
    }
  }
  result = result.replace(SECRET_PATTERNS[0]!, "[REDACTED_PRIVATE_KEY]");
  result = result.replace(SECRET_PATTERNS[1]!, "[REDACTED_GITHUB_TOKEN]");
  result = result.replace(SECRET_PATTERNS[2]!, "[REDACTED_GITHUB_TOKEN]");
  result = result.replace(SECRET_PATTERNS[3]!, "[REDACTED_USEAGENT_KEY]");
  result = result.replace(SECRET_PATTERNS[4]!, "[REDACTED_AWS_KEY]");
  result = result.replace(SECRET_PATTERNS[5]!, "$1[REDACTED]");
  result = result.replace(SECRET_PATTERNS[6]!, "$1[REDACTED]$3");
  return result;
}
