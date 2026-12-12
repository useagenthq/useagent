import { mkdir, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { cloneSkillFilesAtHead } from "../wiki-gen/clone";
import { readSkillFiles } from "./discovery";

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

const [remoteUrl, maxCandidatesText, symlinkTarget] = Bun.argv.slice(2);
if (!remoteUrl || !maxCandidatesText || !symlinkTarget) {
  throw new Error("expected remote URL, candidate limit, and symlink target");
}

const maxCandidates = Number.parseInt(maxCandidatesText, 10);
if (!Number.isSafeInteger(maxCandidates) || maxCandidates < 1) {
  throw new Error("candidate limit must be a positive integer");
}

const cloned = await cloneSkillFilesAtHead(
  "local/fixture",
  {
    orgId: "org-test",
    token: null,
    owner: "local",
    source: "pat",
    connectionId: null,
  },
  maxCandidates,
  remoteUrl,
);

let result: Record<string, unknown>;
try {
  const files = await readSkillFiles(cloned.dir, cloned.paths);
  const materialized = {
    literal: await exists(join(cloned.dir, ":!evil/SKILL.md")),
    big: await exists(join(cloned.dir, "big.bin")),
    nonSkill: await exists(join(cloned.dir, "docs/notSKILL.md")),
    symlink: await exists(join(cloned.dir, "linked/SKILL.md")),
  };

  await mkdir(join(cloned.dir, "manual"));
  await symlink(symlinkTarget, join(cloned.dir, "manual", "SKILL.md"));
  await writeFile(join(cloned.dir, "blocked"), "not a directory");
  const unreadableFiles = await readSkillFiles(cloned.dir, [
    "manual/SKILL.md",
    "missing/SKILL.md",
    "blocked/SKILL.md",
  ]);

  result = {
    checkoutDir: cloned.dir,
    paths: cloned.paths,
    treePaths: cloned.treePaths,
    skillBoundaryPaths: cloned.skillBoundaryPaths,
    treeTruncated: cloned.treeTruncated,
    truncated: cloned.truncated,
    files,
    materialized,
    unreadableFiles,
  };
} finally {
  await cloned.cleanup();
}

process.stdout.write(
  JSON.stringify({
    ...result,
    cleanedUp: !(await exists(cloned.dir)),
  }),
);
