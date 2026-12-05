import { describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { cloneSkillFilesAtHead } from "../wiki-gen/clone";

const exec = promisify(execFile);

interface CloneResult {
  checkoutDir: string;
  paths: string[];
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
      expect(await exists(join(source, "big.bin"))).toBe(true);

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
});
