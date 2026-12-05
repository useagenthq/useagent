import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listSkillPathsInDir, readSkillFiles } from "./discovery";

describe("readSkillFiles", () => {
  test("reads a regular SKILL.md and skips a symlinked SKILL.md", async () => {
    const root = await mkdtemp(join(tmpdir(), "skill-discovery-symlink-"));
    const cloneDir = join(root, "clone");
    const realPath = "real/SKILL.md";
    const linkedPath = "linked/SKILL.md";
    try {
      await mkdir(join(cloneDir, "real"), { recursive: true });
      await mkdir(join(cloneDir, "linked"), { recursive: true });
      await writeFile(join(cloneDir, realPath), "# Real skill\n");
      const outside = join(root, "outside.md");
      await writeFile(outside, "outside secret\n");
      await symlink(outside, join(cloneDir, linkedPath));

      expect(await readSkillFiles(cloneDir, [realPath, linkedPath])).toEqual([
        { path: "real/SKILL.md", sizeBytes: 13, text: "# Real skill\n" },
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("does not list a SKILL.md through a symlinked directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "skill-discovery-symlink-dir-"));
    const cloneDir = join(root, "clone");
    try {
      await mkdir(join(cloneDir, "real"), { recursive: true });
      await writeFile(join(cloneDir, "real", "SKILL.md"), "# Real skill\n");
      const outside = join(root, "outside");
      await mkdir(join(outside, "nested"), { recursive: true });
      await writeFile(join(outside, "nested", "SKILL.md"), "outside secret\n");
      await symlink(outside, join(cloneDir, "linked"));

      expect(await listSkillPathsInDir(cloneDir)).toEqual(["real/SKILL.md"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
