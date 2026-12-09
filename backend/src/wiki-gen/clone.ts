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

/** One-shot git auth env (http.extraHeader, never written to .git/config). The
 *  header is scoped to https://github.com/, so no other host (an LFS server, a
 *  submodule or a test remote) ever receives the credential. */
export function gitAuthEnv(token: string | null): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (token) {
    env.GIT_CONFIG_COUNT = "1";
    env.GIT_CONFIG_KEY_0 = "http.https://github.com/.extraHeader";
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
  treePaths: string[];
  skillBoundaryPaths: string[];
  treeTruncated: boolean;
  truncated: boolean;
}

/** Total bytes of SKILL.md files one scan may check out. Above GitHub's 100 MiB
 *  file limit, so one oversized file is still only reported as skipped, and
 *  1,000 files at the 64 KiB skill cap (62.5 MiB) fit. */
const MAX_SKILL_CHECKOUT_BYTES = 128 * 1024 * 1024;
/** GitHub's recursive tree endpoint stops at 100,000 entries. Keep the clone
 * scan at the same bounded shape even though it reads the tree locally. */
const MAX_TREE_PATHS = 100_000;
/** Bound the retained path text as well as the entry count. */
const MAX_TREE_PATH_CHARACTERS = 8 * 1024 * 1024;

export function canKeepTreePath(
  pathCount: number,
  pathCharacters: number,
  path: string,
  maxPaths: number = MAX_TREE_PATHS,
  maxCharacters: number = MAX_TREE_PATH_CHARACTERS,
): boolean {
  return pathCount < maxPaths && pathCharacters + path.length <= maxCharacters;
}

/** The SKILL.md files a scan would check out are larger in total than the cap. */
export class SkillCheckoutTooLargeError extends Error {
  constructor(repo: string, bytes: number) {
    super(
      `${repo} is too large to scan (its SKILL.md files total ${Math.ceil(bytes / 1024 / 1024)} MB; ` +
        `the limit is ${MAX_SKILL_CHECKOUT_BYTES / 1024 / 1024} MB).`,
    );
    this.name = "SkillCheckoutTooLargeError";
  }
}

/** SKILL.md paths in HEAD's tree with their blob ids, plus a bounded file-path
 * index. The skill limit stops the process; a full path index keeps scanning
 * for skills but stops retaining ordinary paths. */
async function listSkillPathsInTree(
  dir: string,
  timeoutMs: number,
  limit: number,
): Promise<{
  skills: Array<{ path: string; blobId: string }>;
  treePaths: string[];
  skillBoundaryPaths: string[];
  skillTruncated: boolean;
  treeTruncated: boolean;
}> {
  return await new Promise((resolve, reject) => {
    const child = spawn("git", ["-C", dir, "ls-tree", "-r", "-z", "HEAD"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const skills: Array<{ path: string; blobId: string }> = [];
    const treePaths: string[] = [];
    const skillBoundaryPaths: string[] = [];
    let pending: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let stderr = "";
    let timedOut = false;
    let skillTruncated = false;
    let treeTruncated = false;
    let treePathCharacters = 0;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    const addRecord = (record: Buffer) => {
      const tab = record.indexOf(0x09);
      if (tab === -1) return;
      const [mode, type, blobId] = record.subarray(0, tab).toString("ascii").split(" ");
      if (type !== "blob" || !blobId) return;
      let path: string;
      try {
        path = decoder.decode(record.subarray(tab + 1));
      } catch {
        return;
      }
      const regularFile = mode === "100644" || mode === "100755";
      const skillBoundary = isSkillPath(path);
      if (
        (regularFile || skillBoundary) &&
        !treeTruncated &&
        canKeepTreePath(
          treePaths.length + skillBoundaryPaths.length,
          treePathCharacters,
          path,
        )
      ) {
        if (regularFile) treePaths.push(path);
        else skillBoundaryPaths.push(path);
        treePathCharacters += path.length;
      } else if (regularFile || skillBoundary) {
        treeTruncated = true;
      }
      if (regularFile && skillBoundary) skills.push({ path, blobId });
      if (skills.length >= limit) {
        skillTruncated = true;
        treeTruncated = true;
        child.kill("SIGKILL");
      }
    };

    child.stdout.on("data", (chunk: Buffer) => {
      if (skillTruncated) return;
      pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
      let nul = pending.indexOf(0);
      while (nul !== -1 && !skillTruncated) {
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
      } else if (code !== 0 && !skillTruncated) {
        reject(new Error(`git ls-tree failed: ${stderr.trim().slice(0, 200)}`));
      } else {
        resolve({
          skills: skills.sort((a, b) => a.path.localeCompare(b.path)),
          treePaths,
          skillBoundaryPaths,
          skillTruncated,
          treeTruncated,
        });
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

/** Clone tree metadata first, size the SKILL.md blobs, then materialize only
 *  those files. Throws {@link SkillCheckoutTooLargeError} above the size cap. */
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
    const listed = await listSkillPathsInTree(
      dir,
      remainingCloneTime(deadline, timeoutMs),
      maxCandidates + 1,
    );
    const commitSha = shaOutput.trim();
    if (!/^[0-9a-f]{40}$/.test(commitSha)) {
      throw new Error(`clone of ${repo} has no HEAD commit`);
    }
    const truncated = listed.skillTruncated || listed.skills.length > maxCandidates;
    const kept = listed.skills.slice(0, maxCandidates);
    const paths = kept.map((skill) => skill.path);
    if (kept.length > 0) {
      // Size the files before any checkout: fetch each distinct blob once into
      // the object store, then sum the tree's size for every path the checkout
      // below will write, so a blob listed under many paths counts each time.
      const blobIds = [...new Set(kept.map((skill) => skill.blobId))];
      await exec(
        "git",
        [
          "-C",
          dir,
          "-c",
          "fetch.negotiationAlgorithm=noop",
          "fetch",
          "--no-tags",
          "--no-write-fetch-head",
          "--recurse-submodules=no",
          "--filter=blob:none",
          "origin",
          ...blobIds,
        ],
        {
          env,
          timeout: remainingCloneTime(deadline, timeoutMs),
          killSignal: "SIGKILL",
          maxBuffer: 16 * 1024 * 1024,
        },
      );
      let checkoutBytes = 0;
      for (let index = 0; index < paths.length; index += 100) {
        const { stdout } = await exec(
          "git",
          [
            "--literal-pathspecs",
            "-C",
            dir,
            "ls-tree",
            "-l",
            "-z",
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
        // Each record is "<mode> <type> <blob> <size>\t<path>".
        for (const record of stdout.split("\0")) {
          if (record) checkoutBytes += Number(record.split(/\s+/)[3]);
        }
      }
      if (!Number.isSafeInteger(checkoutBytes)) {
        throw new Error(`could not read the SKILL.md sizes of ${repo}`);
      }
      if (checkoutBytes > MAX_SKILL_CHECKOUT_BYTES) {
        throw new SkillCheckoutTooLargeError(repo, checkoutBytes);
      }
    }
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
      treePaths: listed.treePaths,
      skillBoundaryPaths: listed.skillBoundaryPaths,
      treeTruncated: listed.treeTruncated,
      truncated,
      cleanup,
    };
  } catch (e) {
    await cleanup();
    if (e instanceof SkillCheckoutTooLargeError) throw e;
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
