import { describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { canKeepTreePath, cloneSkillFilesAtHead, gitAuthEnv } from "../wiki-gen/clone";

const exec = promisify(execFile);

interface CloneResult {
  checkoutDir: string;
  paths: string[];
  treePaths: string[];
  skillBoundaryPaths: string[];
  treeTruncated: boolean;
  truncated: boolean;
  files: Array<{ path: string; sizeBytes: number; text: string }>;
  materialized: {
    literal: boolean;
    big: boolean;
    nonSkill: boolean;
    symlink: boolean;
  };
  unreadableFiles: unknown[];
  cleanedUp: boolean;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

function runRealClone(remoteUrl: string, maxCandidates: number, symlinkTarget: string): CloneResult {
  const child = Bun.spawnSync([
    process.execPath,
    join(import.meta.dir, "discovery-clone-subprocess.ts"),
    remoteUrl,
    String(maxCandidates),
    symlinkTarget,
  ]);
  if (child.exitCode !== 0) {
    throw new Error(child.stderr.toString() || `clone subprocess exited ${child.exitCode}`);
  }
  return JSON.parse(child.stdout.toString()) as CloneResult;
}

describe("cloneSkillFilesAtHead", () => {
  test("checks out only regular skill files from a partial clone", async () => {
    const root = await mkdtemp(join(tmpdir(), "skill-partial-clone-test-"));
    const source = join(root, "source");
    const bare = join(root, "remote.git");
    const files: Record<string, string | Buffer> = {
      ".claude/skills/a/SKILL.md": "# Claude skill\n",
      ":!evil/SKILL.md": "# Literal skill\n",
      "SKILL.md": "# Root skill\n",
      "docs/notSKILL.md": "# Not a skill\n",
      "lower/skill.md": "# Lower skill\n",
      "target.md": "# Symlink target\n",
      "x/y/SKILL.md": "# Nested skill\n",
      "big.bin": Buffer.alloc(5 * 1024 * 1024, 0x62),
    };
    try {
      await mkdir(source, { recursive: true });
      for (const [path, contents] of Object.entries(files)) {
        const absolute = join(source, path);
        await mkdir(dirname(absolute), { recursive: true });
        await writeFile(absolute, contents);
      }
      await mkdir(join(source, "linked"), { recursive: true });
      await symlink("../target.md", join(source, "linked", "SKILL.md"));
      expect(await exists(source)).toBe(true);
      for (const path of [...Object.keys(files), "linked/SKILL.md"]) {
        expect(await exists(join(source, path))).toBe(true);
      }

      await exec("git", ["init", "-q", "-b", "main", source]);
      await exec("git", ["-C", source, "config", "user.name", "Test User"]);
      await exec("git", ["-C", source, "config", "user.email", "test@example.com"]);
      await exec("git", ["-C", source, "add", "."]);
      await exec("git", ["-C", source, "commit", "-q", "-m", "fixture"]);
      await exec("git", ["clone", "-q", "--bare", source, bare]);
      await exec("git", ["-C", bare, "config", "uploadpack.allowFilter", "true"]);
      await exec("git", ["-C", bare, "config", "uploadpack.allowAnySHA1InWant", "true"]);
      expect(await exists(bare)).toBe(true);

      const expectedPaths = [
        ".claude/skills/a/SKILL.md",
        ":!evil/SKILL.md",
        "SKILL.md",
        "lower/skill.md",
        "x/y/SKILL.md",
      ].sort((a, b) => a.localeCompare(b));
      const expectedContents: Record<string, string> = {
        ".claude/skills/a/SKILL.md": "# Claude skill\n",
        ":!evil/SKILL.md": "# Literal skill\n",
        "SKILL.md": "# Root skill\n",
        "lower/skill.md": "# Lower skill\n",
        "x/y/SKILL.md": "# Nested skill\n",
      };
      const cloned = runRealClone(pathToFileURL(bare).href, 1000, join(source, "target.md"));
      expect(cloned.paths).toEqual(expectedPaths);
      expect(new Set(cloned.treePaths)).toEqual(
        new Set([
          ".claude/skills/a/SKILL.md",
          ":!evil/SKILL.md",
          "big.bin",
          "docs/notSKILL.md",
          "lower/skill.md",
          "SKILL.md",
          "target.md",
          "x/y/SKILL.md",
        ]),
      );
      expect(cloned.treeTruncated).toBe(false);
      expect(cloned.skillBoundaryPaths).toEqual(["linked/SKILL.md"]);
      expect(cloned.truncated).toBe(false);
      expect(cloned.files).toEqual(
        expectedPaths.map((path) => ({
          path,
          sizeBytes: Buffer.byteLength(expectedContents[path]!),
          text: expectedContents[path]!,
        })),
      );
      expect(cloned.materialized).toEqual({
        literal: true,
        big: false,
        nonSkill: false,
        symlink: false,
      });
      expect(cloned.unreadableFiles).toEqual([]);
      expect(cloned.cleanedUp).toBe(true);
      expect(await exists(cloned.checkoutDir)).toBe(false);

      const limited = runRealClone(pathToFileURL(bare).href, 2, join(source, "target.md"));
      expect(limited.paths).toEqual(expectedPaths.slice(0, 2));
      expect(limited.treeTruncated).toBe(true);
      expect(limited.truncated).toBe(true);
      expect(limited.cleanedUp).toBe(true);
      expect(await exists(limited.checkoutDir)).toBe(false);

      await expect(
        cloneSkillFilesAtHead(
          "local/fixture",
          {
            orgId: "org-test",
            token: null,
            owner: "local",
            source: "pat",
            connectionId: null,
          },
          1000,
          pathToFileURL(bare).href,
          1,
        ),
      ).rejects.toThrow("failed to clone local/fixture: timed out after 1 ms");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("refuses large blobs listed under many skill paths before any checkout", async () => {
    const root = await mkdtemp(join(tmpdir(), "skill-size-cap-test-"));
    const source = join(root, "source");
    const bare = join(root, "remote.git");
    const scratch = join(root, "scratch");
    const trace = join(root, "git-trace.log");
    const saved = { SCRATCH_DIR: process.env.SCRATCH_DIR, GIT_TRACE: process.env.GIT_TRACE };
    try {
      await mkdir(scratch, { recursive: true });
      await exec("git", ["init", "-q", "-b", "main", source]);
      await exec("git", ["-C", source, "config", "user.name", "Test User"]);
      await exec("git", ["-C", source, "config", "user.email", "test@example.com"]);
      // Two 2 MiB blobs, each under 35 SKILL.md paths: 140 MiB on disk if checked out.
      const blobs: string[] = [];
      for (const fill of [0x61, 0x62]) {
        const file = join(root, `large-${fill}.md`);
        await writeFile(file, Buffer.alloc(2 * 1024 * 1024, fill));
        blobs.push((await exec("git", ["-C", source, "hash-object", "-w", file])).stdout.trim());
      }
      await exec("git", [
        "-C",
        source,
        "update-index",
        "--add",
        ...Array.from({ length: 70 }, (_, index) => [
          "--cacheinfo",
          `100644,${blobs[index % 2]},skills/${index}/SKILL.md`,
        ]).flat(),
      ]);
      await exec("git", ["-C", source, "commit", "-q", "-m", "fixture"]);
      await exec("git", ["clone", "-q", "--bare", source, bare]);
      await exec("git", ["-C", bare, "config", "uploadpack.allowFilter", "true"]);
      await exec("git", ["-C", bare, "config", "uploadpack.allowAnySHA1InWant", "true"]);

      process.env.SCRATCH_DIR = scratch;
      process.env.GIT_TRACE = trace;
      await expect(
        cloneSkillFilesAtHead(
          "local/fixture",
          { orgId: "org-test", token: null, owner: "local", source: "pat", connectionId: null },
          1000,
          pathToFileURL(bare).href,
        ),
      ).rejects.toThrow(
        "local/fixture is too large to scan (its SKILL.md files total 140 MB; the limit is 128 MB).",
      );
      const gitTrace = await readFile(trace, "utf8");
      expect(gitTrace).toContain("built-in: git clone");
      // Both blobs arrive in one fetch, not one lazy fetch per blob.
      expect(gitTrace.match(/built-in: git fetch/g)).toHaveLength(1);
      expect(gitTrace).not.toContain("built-in: git checkout");
      expect(await readdir(scratch)).toEqual([]);
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await rm(root, { recursive: true, force: true });
    }
  });

  test("keeps finding skills after the tree path count cap is reached", async () => {
    const root = await mkdtemp(join(tmpdir(), "skill-tree-repeat-test-"));
    const source = join(root, "source");
    const bare = join(root, "remote.git");
    try {
      await exec("git", ["init", "-q", "-b", "main", source]);
      await exec("git", ["-C", source, "config", "user.name", "Test User"]);
      await exec("git", ["-C", source, "config", "user.email", "test@example.com"]);
      await writeFile(join(root, "SKILL.md"), "# Late skill\n");
      const blob = (
        await exec("git", ["-C", source, "hash-object", "-w", join(root, "SKILL.md")])
      ).stdout.trim();
      const mktree = (entries: string): string => {
        const made = Bun.spawnSync(["git", "-C", source, "mktree"], {
          stdin: Buffer.from(entries),
        });
        if (made.exitCode !== 0) throw new Error(made.stderr.toString());
        return made.stdout.toString().trim();
      };
      // The repeated ordinary file fills the path index before z/SKILL.md.
      let tree = mktree(`100644 blob ${blob}\tfile.md\n`);
      for (let level = 0; level < 17; level += 1) {
        tree = mktree(`040000 tree ${tree}\ta\n040000 tree ${tree}\tb\n`);
      }
      const skillTree = mktree(`100644 blob ${blob}\tSKILL.md\n`);
      tree = mktree(`040000 tree ${tree}\ta\n040000 tree ${skillTree}\tz\n`);
      const commit = (
        await exec("git", ["-C", source, "commit-tree", tree, "-m", "fixture"])
      ).stdout.trim();
      await exec("git", ["-C", source, "update-ref", "refs/heads/main", commit]);
      await exec("git", ["clone", "-q", "--bare", source, bare]);
      await exec("git", ["-C", bare, "config", "uploadpack.allowFilter", "true"]);
      await exec("git", ["-C", bare, "config", "uploadpack.allowAnySHA1InWant", "true"]);

      const cloned = await cloneSkillFilesAtHead(
        "local/fixture",
        { orgId: "org-test", token: null, owner: "local", source: "pat", connectionId: null },
        2,
        pathToFileURL(bare).href,
        10_000,
      );
      try {
        expect(cloned.paths).toEqual(["z/SKILL.md"]);
        expect(cloned.treePaths).toHaveLength(100_000);
        expect(cloned.skillBoundaryPaths).toEqual([]);
        expect(cloned.treeTruncated).toBe(true);
        expect(cloned.truncated).toBe(false);
      } finally {
        await cloned.cleanup();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("stops a tree with 2^24 repeated SKILL.md paths at the skill limit", async () => {
    const root = await mkdtemp(join(tmpdir(), "skill-tree-repeat-kill-test-"));
    const source = join(root, "source");
    const bare = join(root, "remote.git");
    try {
      await mkdir(source);
      await exec("git", ["init", "-q", "-b", "main", source]);
      await exec("git", ["-C", source, "config", "user.name", "Test User"]);
      await exec("git", ["-C", source, "config", "user.email", "test@example.com"]);
      await writeFile(join(root, "SKILL.md"), "# Repeated skill\n");
      const blob = (
        await exec("git", ["-C", source, "hash-object", "-w", join(root, "SKILL.md")])
      ).stdout.trim();
      const mktree = (input: string): string => {
        const made = Bun.spawnSync(["git", "-C", source, "mktree"], {
          stdin: Buffer.from(input),
          stdout: "pipe",
          stderr: "pipe",
        });
        if (made.exitCode !== 0) throw new Error(made.stderr.toString());
        return made.stdout.toString().trim();
      };
      let tree = mktree(`100644 blob ${blob}\tSKILL.md\n`);
      for (let level = 0; level < 24; level += 1) {
        tree = mktree(`040000 tree ${tree}\ta\n040000 tree ${tree}\tb\n`);
      }
      const commit = (
        await exec("git", ["-C", source, "commit-tree", tree, "-m", "fixture"])
      ).stdout.trim();
      await exec("git", ["-C", source, "update-ref", "refs/heads/main", commit]);
      await exec("git", ["clone", "--bare", "-q", source, bare]);

      const cloned = await cloneSkillFilesAtHead(
        "local/fixture",
        { orgId: "org-test", token: null, owner: "local", source: "pat", connectionId: null },
        1,
        pathToFileURL(bare).href,
        10_000,
      );
      try {
        expect(cloned.paths).toEqual([`${"a/".repeat(24)}SKILL.md`]);
        expect(cloned.truncated).toBe(true);
        expect(cloned.treeTruncated).toBe(true);
      } finally {
        await cloned.cleanup();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("bounds retained tree paths by both count and total characters", () => {
    expect(canKeepTreePath(1, 4, "ab", 2, 6)).toBe(true);
    expect(canKeepTreePath(2, 4, "ab", 2, 100)).toBe(false);
    expect(canKeepTreePath(1, 4, "abc", 2, 6)).toBe(false);
  });

  test("git applies the credential header to github.com URLs only", async () => {
    const env = gitAuthEnv("ghp_scope_test_secret");
    const github = await exec(
      "git",
      ["config", "--get-urlmatch", "http.extraHeader", "https://github.com/acme/skills.git"],
      { env },
    );
    expect(github.stdout.trim()).toBe(
      `Authorization: Basic ${Buffer.from("x-access-token:ghp_scope_test_secret").toString("base64")}`,
    );
    for (const url of ["http://127.0.0.1:9/acme/skills.git", "https://lfs.example.com/acme"]) {
      await expect(
        exec("git", ["config", "--get-urlmatch", "http.extraHeader", url], { env }),
      ).rejects.toThrow();
    }
  });

  test("sends the GitHub credential to no other host and keeps it out of the error", async () => {
    const token = "ghp_scope_test_secret";
    const authorizations: Array<string | null> = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        authorizations.push(request.headers.get("authorization"));
        return new Response("not found", { status: 404 });
      },
    });
    try {
      const failure = await cloneSkillFilesAtHead(
        "local/fixture",
        { orgId: "org-test", token, owner: "local", source: "pat", connectionId: null },
        1000,
        `http://127.0.0.1:${server.port}/local/fixture.git`,
      ).then(
        () => null,
        (error: unknown) => error,
      );

      expect(failure).toBeInstanceOf(Error);
      expect(authorizations.length).toBeGreaterThan(0);
      expect(authorizations.filter((authorization) => authorization !== null)).toEqual([]);
      const message = (failure as Error).message;
      expect(message).not.toContain(token);
      expect(message).not.toContain(Buffer.from(`x-access-token:${token}`).toString("base64"));
    } finally {
      await server.stop(true);
    }
  });
});
