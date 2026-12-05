/**
 * Server-side shallow clone of a repo into a temp dir, using the backend-held
 * org-scoped GitHub access object (resolved once through src/github/auth.ts and
 * passed through list/head/clone/read). First-party harness code, so this runs OUTSIDE
 * any sandbox — no Daytona spend. The clone is deleted after the wiki is built.
 *
 * The credential is applied one-shot as an http.extraHeader for THIS clone only
 * (never written to .git/config), and Basic auth with the "x-access-token"
 * username is the form GitHub's smart-HTTP endpoint accepts for both a PAT and
 * an App token (a Bearer header is API-only). Same convention as the sandbox
 * clone in src/engines/opencode-server.ts.
 */
import { execFile, spawn } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { GithubRepositoryAccess } from "../github/auth";
import { isSkillPath } from "../github/skill-path";

const exec = promisify(execFile);
const CLONE_TIMEOUT_MS = 120_000;
/** Directories left by releases before the product rename are still cleaned. */
export const LEGACY_REPOSITORY_SCRATCH_PREFIXES = ["skynet-wiki-", "skynet-read-"] as const;
const REPOSITORY_SCRATCH_PREFIXES = [
  "useagent-wiki-",
  "useagent-read-",
  "useagent-skill-scan-",
  ...LEGACY_REPOSITORY_SCRATCH_PREFIXES,
] as const;

export function repositoryScratchRoot(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return env.SCRATCH_DIR?.trim() || tmpdir();
}

export async function cleanupRepositoryScratch(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<{ readonly removed: number; readonly failures: readonly string[] }> {
  const root = env.SCRATCH_DIR?.trim();
  if (!root) return { removed: 0, failures: [] };
  const entries = await readdir(root, { withFileTypes: true });
  let removed = 0;
  const failures: string[] = [];
  for (const entry of entries) {
    if (!REPOSITORY_SCRATCH_PREFIXES.some((prefix) => entry.name.startsWith(prefix))) continue;
    try {
      await rm(join(root, entry.name), { recursive: true, force: true });
      removed += 1;
    } catch (error) {
      failures.push(`${entry.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { removed, failures };
}

export interface ClonedRepo {
  dir: string;
  defaultBranch: string;
  cleanup: () => Promise<void>;
}

/** `owner/name` shape guard — the same cheap gate the repo picker uses. */
export function isValidRepoRef(ref: string): boolean {
  return /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(ref);
}

/** One-shot git auth env (http.extraHeader, never written to .git/config). */
function gitAuthEnv(token: string | null): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (token) {
    env.GIT_CONFIG_COUNT = "1";
    env.GIT_CONFIG_KEY_0 = "http.extraHeader";
    env.GIT_CONFIG_VALUE_0 = `Authorization: Basic ${Buffer.from(
      `x-access-token:${token}`,
    ).toString("base64")}`;
  }
  return env;
}

/** The repo exists but has no commits yet, so there is no HEAD to read. */
export class EmptyRepositoryError extends Error {
  constructor(repo: string) {
    super(`${repo} has no commits yet`);
    this.name = "EmptyRepositoryError";
  }
}

/**
 * Resolve a repo's remote HEAD commit sha over the git smart-HTTP protocol
 * (`ls-remote`), the same transport the clone uses. This exists because the
 * REST git-data surface (`/commits/{ref}`, `/git/trees`) 404s under the
 * backend's credentials against this org while the git protocol works.
 */
export async function resolveRemoteHeadSha(
  repo: string,
  access: GithubRepositoryAccess,
): Promise<string> {
  if (!isValidRepoRef(repo)) throw new Error(`invalid repo ref: ${repo}`);
  const url = `https://github.com/${repo}.git`;
  let stdout: string;
  try {
    ({ stdout } = await exec("git", ["ls-remote", url, "HEAD"], {
      env: gitAuthEnv(access.token),
      timeout: 30_000,
      maxBuffer: 1024 * 1024,
    }));
  } catch (e) {
    const msg =
      e instanceof Error
        ? e.message.replace(/x-access-token:[^@\s]+/g, "x-access-token:***")
        : String(e);
    throw new Error(`failed to resolve HEAD of ${repo}: ${msg.slice(0, 200)}`);
  }
  // ls-remote succeeds with no output on a repo that has no commits.
  if (stdout.trim() === "") throw new EmptyRepositoryError(repo);
  const sha = stdout.trim().split(/\s+/)[0];
  if (!sha || !/^[0-9a-f]{40}$/.test(sha)) {
    throw new Error(`failed to resolve HEAD of ${repo}: no HEAD ref returned`);
  }
  return sha;
}

/**
 * Shallow-clone `owner/name` into a fresh temp dir. Returns the dir, the checked
 * out default branch, and a cleanup fn. Throws (honestly, credential-free) on
 * failure; the caller turns that into a failed job.
 */
export async function cloneRepoToTemp(
  repo: string,
  access: GithubRepositoryAccess,
): Promise<ClonedRepo> {
  if (!isValidRepoRef(repo)) throw new Error(`invalid repo ref: ${repo}`);
  const url = `https://github.com/${repo}.git`;
  const dir = await mkdtemp(join(repositoryScratchRoot(), "useagent-wiki-"));
  const cleanup = async () => {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  };

  // Token via env only. Absent token -> public clone.
  const env = gitAuthEnv(access.token);

  try {
    await exec("git", ["clone", "--depth", "1", url, dir], {
      env,
      timeout: CLONE_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch (e) {
    await cleanup();
    // Never echo the credential — git failures reference only the URL.
    const msg = e instanceof Error ? e.message.replace(/x-access-token:[^@\s]+/g, "x-access-token:***") : String(e);
    throw new Error(`failed to clone ${repo}: ${msg.slice(0, 200)}`);
  }

  let defaultBranch = "main";
  try {
    const { stdout } = await exec("git", ["-C", dir, "rev-parse", "--abbrev-ref", "HEAD"], {
      timeout: 15_000,
    });
    defaultBranch = stdout.trim() || "main";
  } catch {
    // Keep the "main" default.
  }

  return { dir, defaultBranch, cleanup };
}

export interface ClonedRepoAtHead extends ClonedRepo {
  commitSha: string;
}

export interface ClonedSkillFilesAtHead extends ClonedRepoAtHead {
  paths: string[];
  truncated: boolean;
}

async function listSkillPathsInTree(
  dir: string,
  timeoutMs: number,
): Promise<{ paths: string[]; count: number }> {
  return await new Promise((resolve, reject) => {
    const child = spawn("git", ["-C", dir, "ls-tree", "-r", "-z", "HEAD"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const paths: string[] = [];
    let matchingCount = 0;
    let pending: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    const addRecord = (record: Buffer) => {
      const tab = record.indexOf(0x09);
      if (tab === -1) return;
      const [mode, type] = record.subarray(0, tab).toString("ascii").split(" ");
      if ((mode !== "100644" && mode !== "100755") || type !== "blob") return;
      let path: string;
      try {
        path = decoder.decode(record.subarray(tab + 1));
      } catch {
        return;
      }
      if (isSkillPath(path)) {
        matchingCount += 1;
        paths.push(path);
      }
    };

    child.stdout.on("data", (chunk: Buffer) => {
      pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
      let nul = pending.indexOf(0);
      while (nul !== -1) {
        addRecord(pending.subarray(0, nul));
        pending = pending.subarray(nul + 1);
        nul = pending.indexOf(0);
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 8_192) stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error("git ls-tree timed out"));
      } else if (code !== 0) {
        reject(new Error(`git ls-tree failed: ${stderr.trim().slice(0, 200)}`));
      } else {
        resolve({ paths: paths.sort((a, b) => a.localeCompare(b)), count: matchingCount });
      }
    });
  });
}

function remainingCloneTime(deadline: number, timeoutMs: number): number {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error(`timed out after ${timeoutMs} ms`);
  return remaining;
}

function cloneTimedOut(error: unknown, deadline: number): boolean {
  return (
    Date.now() >= deadline ||
    (typeof error === "object" && error !== null && "killed" in error && error.killed === true) ||
    (error instanceof Error && error.message.includes("timed out"))
  );
}

/** Clone tree metadata first, then materialize only SKILL.md blobs. */
export async function cloneSkillFilesAtHead(
  repo: string,
  access: GithubRepositoryAccess,
  maxCandidates: number,
  remoteUrl?: string,
  timeoutMs: number = CLONE_TIMEOUT_MS,
): Promise<ClonedSkillFilesAtHead> {
  const deadline = Date.now() + timeoutMs;
  if (!isValidRepoRef(repo)) throw new Error(`invalid repo ref: ${repo}`);
  const url = remoteUrl ?? `https://github.com/${repo}.git`;
  const dir = await mkdtemp(join(repositoryScratchRoot(), "useagent-skill-scan-"));
  const cleanup = async () => {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  };
  const env = gitAuthEnv(access.token);

  try {
    await exec("git", ["clone", "--depth", "1", "--filter=blob:none", "--no-checkout", url, dir], {
      env,
      timeout: remainingCloneTime(deadline, timeoutMs),
      killSignal: "SIGKILL",
      maxBuffer: 16 * 1024 * 1024,
    });
    const { stdout: shaOutput } = await exec("git", ["-C", dir, "rev-parse", "HEAD"], {
      timeout: remainingCloneTime(deadline, timeoutMs),
      killSignal: "SIGKILL",
    });
    const { stdout: branchOutput } = await exec(
      "git",
      ["-C", dir, "rev-parse", "--abbrev-ref", "HEAD"],
      {
        timeout: remainingCloneTime(deadline, timeoutMs),
        killSignal: "SIGKILL",
      },
    );
    const candidates = await listSkillPathsInTree(
      dir,
      remainingCloneTime(deadline, timeoutMs),
    );
    const commitSha = shaOutput.trim();
    if (!/^[0-9a-f]{40}$/.test(commitSha)) {
      throw new Error(`clone of ${repo} has no HEAD commit`);
    }
    const truncated = candidates.count > maxCandidates;
    const paths = candidates.paths.slice(0, maxCandidates);
    for (let index = 0; index < paths.length; index += 100) {
      await exec(
        "git",
        [
          "--literal-pathspecs",
          "-c",
          "core.symlinks=true",
          "-C",
          dir,
          "checkout",
          "HEAD",
          "--",
          ...paths.slice(index, index + 100),
        ],
        {
          env,
          timeout: remainingCloneTime(deadline, timeoutMs),
          killSignal: "SIGKILL",
          maxBuffer: 16 * 1024 * 1024,
        },
      );
    }
    return {
      dir,
      defaultBranch: branchOutput.trim() || "main",
      commitSha,
      paths,
      truncated,
      cleanup,
    };
  } catch (e) {
    await cleanup();
    if (cloneTimedOut(e, deadline)) {
      throw new Error(`failed to clone ${repo}: timed out after ${timeoutMs} ms`);
    }
    const msg =
      e instanceof Error
        ? e.message.replace(/x-access-token:[^@\s]+/g, "x-access-token:***")
        : String(e);
    throw new Error(`failed to clone ${repo}: ${msg.slice(0, 200)}`);
  }
}

/** Shallow-clone and pin the checked-out HEAD commit sha (skill discovery reads
 *  files from disk and reports the commit those reads were pinned to). */
export async function cloneRepoAtHead(
  repo: string,
  access: GithubRepositoryAccess,
): Promise<ClonedRepoAtHead> {
  const cloned = await cloneRepoToTemp(repo, access);
  try {
    const { stdout } = await exec("git", ["-C", cloned.dir, "rev-parse", "HEAD"], {
      timeout: 15_000,
    });
    const commitSha = stdout.trim();
    if (!/^[0-9a-f]{40}$/.test(commitSha)) {
      throw new Error(`clone of ${repo} has no HEAD commit`);
    }
    return { ...cloned, commitSha };
  } catch (e) {
    await cloned.cleanup();
    throw e;
  }
}

/**
 * Fetch ONE file's text at an EXACT commit (not necessarily HEAD) over the git
 * smart-HTTP protocol. Used by context_read to return the cited `code:` excerpt
 * from the pinned commit. `git init` + shallow `fetch <sha>` + `show <sha>:<path>`
 * avoids a full history clone. Returns null when the path is absent at that
 * commit; throws (credential-free) on a transport/ref failure. `path` is
 * repo-relative and must be a plain path (no `..`, no leading `/`).
 */
export async function readFileAtCommit(
  repo: string,
  commitSha: string,
  path: string,
  access: GithubRepositoryAccess,
): Promise<string | null> {
  if (!isValidRepoRef(repo)) throw new Error(`invalid repo ref: ${repo}`);
  if (!/^[0-9a-f]{7,40}$/.test(commitSha)) throw new Error(`invalid commit sha`);
  if (path.includes("..") || path.startsWith("/")) throw new Error(`invalid file path`);
  const url = `https://github.com/${repo}.git`;
  const env = gitAuthEnv(access.token);
  const dir = await mkdtemp(join(repositoryScratchRoot(), "useagent-read-"));
  const cleanup = async () => {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  };
  try {
    await exec("git", ["-C", dir, "init", "-q"], { env, timeout: 15_000 });
    await exec("git", ["-C", dir, "remote", "add", "origin", url], { env, timeout: 15_000 });
    await exec(
      "git",
      ["-C", dir, "fetch", "-q", "--depth", "1", "origin", commitSha],
      { env, timeout: CLONE_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
    );
    try {
      const { stdout } = await exec("git", ["-C", dir, "show", `${commitSha}:${path}`], {
        timeout: 15_000,
        maxBuffer: 16 * 1024 * 1024,
      });
      return stdout;
    } catch {
      // Path absent at that commit (git show exits non-zero) -> honest null.
      return null;
    }
  } catch (e) {
    const msg =
      e instanceof Error
        ? e.message.replace(/x-access-token:[^@\s]+/g, "x-access-token:***")
        : String(e);
    throw new Error(`failed to read ${repo}@${commitSha}:${path}: ${msg.slice(0, 200)}`);
  } finally {
    await cleanup();
  }
}
