import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { errorMessage } from "../util/error-message";
import {
  cloneSkillFilesAtHead,
  EmptyRepositoryError,
  resolveRemoteHeadSha,
  SkillCheckoutTooLargeError,
} from "../wiki-gen/clone";
import type { GithubRepositoryAccess } from "./auth";
import { isSkillPath } from "./skill-path";

// ---------------------------------------------------------------------------
// GitHub skill discovery ("import Skills from a repo"). Given an
// `owner/name` repo, find every `**/SKILL.md` on the default branch and read
// the ones within the size cap. This is pure GitHub I/O: it returns the raw
// file text + the HEAD commit the read was pinned to; turning that text into a
// versioned skill (frontmatter parse, revisions) lives in src/skills/import.ts.
//
// The scan works from a shallow server-side clone (src/wiki-gen/clone.ts) and
// HEAD resolution uses `git ls-remote`, NOT the REST git-data endpoints
// (`/commits/{ref}`, `/git/trees`, `/git/blobs`): those 404 under the
// backend's credentials against this org while the git protocol and the
// `/contents` API work. The pinned-commit import read stays on `/contents`.
// Auth is an explicit org-scoped access object resolved by src/github/auth.ts;
// the credential never leaves the backend and cannot change mid-operation.
// ---------------------------------------------------------------------------

const GITHUB_API = "https://api.github.com";
const FETCH_TIMEOUT_MS = 8_000;
/** SKILL.md files above this are skipped, never imported (guards against a huge
 *  file blowing up a revision row / the injected context). */
export const MAX_SKILL_BYTES = 64 * 1024;
/** Upper bound on how many SKILL.md files one scan reads. Reads come from a
 *  local shallow clone (cheap disk I/O, not per-file API calls), so this only
 *  bounds the response payload; a repo with more is reported `truncated`.
 *  Sized above the largest real skill repo (542 files) with headroom. */
export const MAX_CANDIDATES = 1000;
export const MAX_PUBLIC_SCAN_REPO_KB = 1024 * 1024;

/** One discovered SKILL.md. `text` is null when the file is over the size cap
 *  (still surfaced so the caller can report the skip honestly). */
export interface DiscoveredSkillFile {
  path: string;
  sizeBytes: number;
  text: string | null;
}

/** The result of scanning a repo: every SKILL.md found on the default branch,
 * pinned to the commit `commitSha`. */
export interface DiscoverResult {
  commitSha: string;
  files: DiscoveredSkillFile[];
  /** Regular file paths from the bounded repository tree listing. */
  treePaths: string[];
  /** Non-regular SKILL.md paths that still bound ownership of nested files. */
  skillBoundaryPaths: string[];
  /** The file-path index was capped; skill discovery still completed. */
  treeTruncated: boolean;
  /** The candidate set was cut off, so the skill list may be incomplete. */
  truncated: boolean;
}

/** A single file fetched at a pinned commit for import. `tooLarge` marks a file
 *  that exists but exceeds the cap; null means the path is not a readable file. */
export type FetchedSkillFile =
  | { path: string; sizeBytes: number; text: string }
  | { path: string; sizeBytes: number; text: null; tooLarge: true };

/** A discovery failure with a routing hint for the HTTP layer. */
export class DiscoveryError extends Error {
  constructor(
    message: string,
    readonly kind:
      | "bad_request"
      | "not_configured"
      | "upstream"
      | "empty_repository"
      | "rate_limited"
      | "too_large",
  ) {
    super(message);
    this.name = "DiscoveryError";
  }
}

/** `owner/name` shape check + split (same char class the repo picker validates). */
export function parseRepoRef(repo: string): { owner: string; name: string } | null {
  if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repo)) return null;
  const [owner, name] = repo.split("/");
  return owner && name ? { owner, name } : null;
}

function ghHeaders(token: string | null): Record<string, string> {
  const h: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "useagent",
  };
  if (token) h.Authorization = `Bearer ${token}`;
  return h;
}

/** GET with a bounded timeout that also covers reading the body. A non-2xx is
 *  an upstream DiscoveryError naming the endpoint + status; a 404 is treated
 *  specially by callers that need it. */
async function ghGet(url: string, token: string | null): Promise<Response> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(url, { headers: ghHeaders(token), signal: ac.signal });
    if (
      response.status === 429 ||
      (response.status === 403 &&
        (response.headers.get("x-ratelimit-remaining") === "0" ||
          response.headers.has("retry-after")))
    ) {
      const reset = response.headers.get("x-ratelimit-reset");
      const resetSeconds = reset && /^\d+$/.test(reset) ? Number(reset) : Number.NaN;
      const retryAfter = response.headers.get("retry-after");
      const retryAfterSeconds =
        retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) : Number.NaN;
      const resetDate = Number.isFinite(resetSeconds)
        ? new Date(resetSeconds * 1000)
        : Number.isFinite(retryAfterSeconds)
          ? new Date(Date.now() + retryAfterSeconds * 1000)
          : null;
      const resetTime =
        resetDate && !Number.isNaN(resetDate.getTime()) ? resetDate.toISOString() : "a few minutes";
      void response.body?.cancel().catch(() => {});
      throw new DiscoveryError(
        `GitHub's rate limit for this organization's GitHub connection was reached. Try again after ${resetTime}.`,
        "rate_limited",
      );
    }
    // Read the body before the timer is cleared, so a body that stalls is cut off too.
    const body = await response.arrayBuffer();
    return new Response(body.byteLength > 0 ? body : null, {
      status: response.status,
      headers: response.headers,
    });
  } catch (err) {
    if (err instanceof DiscoveryError) throw err;
    throw new DiscoveryError(
      `GitHub request failed: ${err instanceof Error ? err.message : "network error"}`,
      "upstream",
    );
  } finally {
    clearTimeout(timer);
  }
}

/** Return GitHub's canonical full name when a repository is publicly visible.
 * Private, internal, and missing repositories fail closed. */
export interface PublicRepoInfo {
  id: number;
  fullName: string;
  sizeKb: number;
}

export async function publicRepoInfo(
  repo: string,
  access: GithubRepositoryAccess,
): Promise<PublicRepoInfo | null> {
  const ref = parseRepoRef(repo);
  if (!ref) throw new DiscoveryError(`invalid repo ref "${repo}"`, "bad_request");

  const res = await ghGet(`${GITHUB_API}/repos/${ref.owner}/${ref.name}`, access.token);
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new DiscoveryError(
      `GitHub repository visibility read failed for ${repo}: HTTP ${res.status}`,
      "upstream",
    );
  }
  if (res.status !== 200) {
    throw new DiscoveryError(
      `GitHub repository visibility read returned an unreadable response for ${repo}`,
      "upstream",
    );
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new DiscoveryError(
      `GitHub repository visibility read returned an unreadable response for ${repo}`,
      "upstream",
    );
  }
  if (typeof body !== "object" || body === null) {
    throw new DiscoveryError(
      `GitHub repository visibility read returned an unreadable response for ${repo}`,
      "upstream",
    );
  }
  const repoInfo = body as {
    id?: unknown;
    full_name?: unknown;
    private?: unknown;
    visibility?: unknown;
    size?: unknown;
  };
  if (typeof repoInfo.full_name !== "string" || !parseRepoRef(repoInfo.full_name)) {
    throw new DiscoveryError(
      `GitHub repository visibility read returned an unreadable response for ${repo}`,
      "upstream",
    );
  }
  if (repoInfo.private !== false || repoInfo.visibility !== "public") return null;
  if (!Number.isSafeInteger(repoInfo.id) || (repoInfo.id as number) <= 0) {
    throw new DiscoveryError(
      `GitHub repository visibility read returned an unreadable response for ${repo}`,
      "upstream",
    );
  }
  if (typeof repoInfo.size !== "number" || !Number.isFinite(repoInfo.size) || repoInfo.size < 0) {
    throw new DiscoveryError(
      `GitHub repository visibility read returned an unreadable response for ${repo}`,
      "upstream",
    );
  }
  return { id: repoInfo.id as number, fullName: repoInfo.full_name, sizeKb: repoInfo.size };
}

/** Resolve GitHub's stable numeric identity for a repository name. GitHub
 * follows renamed repository names, so the returned id also covers old names. */
export async function repositoryIdByName(
  repo: string,
  access: GithubRepositoryAccess,
): Promise<number | null> {
  const ref = parseRepoRef(repo);
  if (!ref) throw new DiscoveryError(`invalid repo ref "${repo}"`, "bad_request");

  const res = await ghGet(`${GITHUB_API}/repos/${ref.owner}/${ref.name}`, access.token);
  if (res.status === 404) return null;
  if (!res.ok || res.status !== 200) {
    throw new DiscoveryError(
      `GitHub repository identity read failed for ${repo}: HTTP ${res.status}`,
      "upstream",
    );
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new DiscoveryError(
      `GitHub repository identity read returned an unreadable response for ${repo}`,
      "upstream",
    );
  }
  const id =
    typeof body === "object" && body !== null ? (body as { id?: unknown }).id : undefined;
  if (!Number.isSafeInteger(id) || (id as number) <= 0) {
    throw new DiscoveryError(
      `GitHub repository identity read returned an unreadable response for ${repo}`,
      "upstream",
    );
  }
  return id as number;
}

/** Read only regular SKILL.md files from a cloned repository. */
export async function readSkillFiles(
  dir: string,
  paths: string[],
): Promise<DiscoveredSkillFile[]> {
  const files = await Promise.all(
    paths.map(async (path): Promise<DiscoveredSkillFile | null> => {
      try {
        const abs = join(dir, path);
        const info = await lstat(abs);
        if (!info.isFile()) return null;
        const sizeBytes = info.size;
        if (sizeBytes > MAX_SKILL_BYTES) return { path, sizeBytes, text: null };
        return { path, sizeBytes, text: await readFile(abs, "utf8") };
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR") return null;
        throw error;
      }
    }),
  );
  return files.filter((file): file is DiscoveredSkillFile => file !== null);
}

/**
 * Scan a repo for SKILL.md files on its default branch. Reads the text of every
 * file within the size cap (oversize ones come back with `text: null` so the
 * caller can skip + report them). Throws a {@link DiscoveryError} on a bad ref,
 * an unconfigured backend, or a GitHub failure.
 */
export async function discoverSkillFiles(
  repo: string,
  access: GithubRepositoryAccess,
): Promise<DiscoverResult> {
  const ref = parseRepoRef(repo);
  if (!ref) throw new DiscoveryError(`invalid repo ref "${repo}"`, "bad_request");

  let cloned: Awaited<ReturnType<typeof cloneSkillFilesAtHead>>;
  try {
    cloned = await cloneSkillFilesAtHead(repo, access, MAX_CANDIDATES);
  } catch (e) {
    if (e instanceof SkillCheckoutTooLargeError) throw new DiscoveryError(e.message, "too_large");
    throw new DiscoveryError(errorMessage(e), "upstream");
  }
  try {
    const files = await readSkillFiles(cloned.dir, cloned.paths);
    return {
      commitSha: cloned.commitSha,
      files,
      treePaths: cloned.treePaths,
      skillBoundaryPaths: cloned.skillBoundaryPaths,
      treeTruncated: cloned.treeTruncated,
      truncated: cloned.truncated,
    };
  } finally {
    await cloned.cleanup();
  }
}

/** Resolve just the HEAD commit sha of a repo's default branch (import pins to it). */
export async function resolveRepoHeadSha(
  repo: string,
  access: GithubRepositoryAccess,
): Promise<string> {
  const ref = parseRepoRef(repo);
  if (!ref) throw new DiscoveryError(`invalid repo ref "${repo}"`, "bad_request");
  try {
    return await resolveRemoteHeadSha(repo, access);
  } catch (e) {
    if (e instanceof EmptyRepositoryError) throw new DiscoveryError(e.message, "empty_repository");
    throw new DiscoveryError(errorMessage(e), "upstream");
  }
}

/**
 * Fetch one SKILL.md at a pinned commit (import path — "read the content at HEAD
 * sha"). Returns the decoded text, a `tooLarge` marker when it exceeds the cap,
 * or null when the path is not a readable file at that commit. Rejects a path
 * that is not a SKILL.md up front (fail closed).
 */
export async function fetchSkillFileAtCommit(
  repo: string,
  path: string,
  commitSha: string,
  access: GithubRepositoryAccess,
): Promise<FetchedSkillFile | null> {
  const ref = parseRepoRef(repo);
  if (!ref) throw new DiscoveryError(`invalid repo ref "${repo}"`, "bad_request");
  if (!isSkillPath(path)) return null;

  const encodedPath = path.split("/").map(encodeURIComponent).join("/");
  const res = await ghGet(
    `${GITHUB_API}/repos/${ref.owner}/${ref.name}/contents/${encodedPath}?ref=${commitSha}`,
    access.token,
  );
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new DiscoveryError(
      `GitHub contents read failed for ${repo}/${path}@${commitSha}: HTTP ${res.status}`,
      "upstream",
    );
  }
  const body = (await res.json()) as {
    type?: string;
    size?: number;
    content?: string;
    encoding?: string;
  };
  if (body.type !== "file") return null;
  const sizeBytes = body.size ?? 0;
  if (sizeBytes > MAX_SKILL_BYTES) {
    return { path, sizeBytes, text: null, tooLarge: true };
  }
  if (body.encoding !== "base64" || typeof body.content !== "string") {
    throw new DiscoveryError(
      `GitHub contents ${repo}/${path} has unexpected encoding "${body.encoding}"`,
      "upstream",
    );
  }
  return { path, sizeBytes, text: Buffer.from(body.content, "base64").toString("utf8") };
}
