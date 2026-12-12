import { afterAll, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { db } from "../src/db/client";
import { skills } from "../src/db/schema";
import { clearRepoCache } from "../src/github/repos";
import {
  adoptImportedSkillSourceId,
  importSkillFromSource,
} from "../src/skills/import-repo";
import backend from "../src/index";
import * as outbound from "../src/skills/outbound";
import { createOrgSession, joinOrg, json, ORIGIN, type OrgSession } from "./helpers";

// ---------------------------------------------------------------------------
// GitHub skill-import routes, end-to-end against the real Hono app + test DB.
// Scan discovery works from a server-side git clone, so the clone module is
// mocked (mock.module) to materialize the fixture files into a temp dir; the
// pinned-commit import read stays on the /contents API, mocked at
// globalThis.fetch (the same seam github-app-auth.test uses). A PAT in env
// forces resolveGithubAuth down the no-network path. Non-github requests pass
// through, so the in-process app fetch is untouched.
// ---------------------------------------------------------------------------

const realFetch = globalThis.fetch;

interface FakeFile {
  text: string;
  /** Declared byte size (defaults to the text length); set large to test the cap. */
  size?: number;
}
interface Fixture {
  defaultBranch: string;
  commitSha: string;
  files: Record<string, FakeFile>;
  scanPaths: string[];
}

// Module-scoped so the fetch mock (installed once) always reads the current one.
let fixture: Fixture;
const visibilityRequests: string[] = [];
const githubRequests: Array<{ path: string; authorization: string | null }> = [];
const cloneTokens: Array<string | null> = [];
/** Run on every visibility check and contents read; the deadline tests use them
 *  to advance a fake clock. */
let onVisibilityRead: () => void = () => {};
let onContentsRead: () => void = () => {};
/** GitHub's current name for pub/old; the rename test changes it. */
let pubOldFullName = "pub/old";
/** The provider id behind a reused full name changes in the collision test. */
let reusedRepoId = 301;

function canonicalDoc(name: string, description: string): string {
  return `---
name: ${name}
description: ${description}
---

# ${name}

${description}

## Overview
- context

## Procedure
1. step a

## Verify
- check
`;
}

function defaultFixture(): Fixture {
  return {
    defaultBranch: "main",
    commitSha: "sha-1111111",
    files: {
      ".claude/skills/deploy/SKILL.md": { text: canonicalDoc("Deploy", "How we ship") },
      "skills/lint/SKILL.md": { text: "# Lint\n\njust lint the code\n" }, // no frontmatter
      "docs/big/SKILL.md": { text: "x", size: 70_000 }, // over the 64KB cap
      "README.md": { text: "not a skill" }, // ignored
    },
    scanPaths: [
      ".claude/skills/deploy/SKILL.md",
      "skills/lint/SKILL.md",
      "docs/big/SKILL.md",
    ],
  };
}

const b64 = (s: string): string => Buffer.from(s, "utf8").toString("base64");
const fileSize = (f: FakeFile): number => f.size ?? Buffer.byteLength(f.text, "utf8");
const blobShaFor = (path: string): string =>
  "blob-" + Buffer.from(path, "utf8").toString("hex").slice(0, 24);
const json200 = (obj: unknown): Response =>
  new Response(JSON.stringify(obj), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

function installGithubMock(): void {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.hostname !== "api.github.com") return realFetch(input as never, init);
    const p = url.pathname;
    githubRequests.push({
      path: p,
      authorization: new Headers(init?.headers).get("authorization"),
    });

    if (p === "/user/repos") {
      return json200([
        { id: 401, fullName: "acme/tools" },
        { id: 402, fullName: "acme/skip" },
        { id: 403, fullName: "acme/idem" },
        { id: 404, fullName: "acme/protected" },
        { id: 405, fullName: "iso/repo" },
        { fullName: "acme/no-id" },
      ].map(({ id, fullName }) => ({
        ...(id === undefined ? {} : { id }),
        full_name: fullName,
        name: fullName.split("/")[1],
        private: true,
        default_branch: "main",
        archived: false,
      })));
    }

    const repository = /^\/repos\/([^/]+\/[^/]+)$/.exec(p)?.[1];
    if (repository) {
      visibilityRequests.push(repository);
      onVisibilityRead();
      if (repository === "pub/skills") {
        return json200({ id: 101, full_name: "Pub/Skills", private: false, visibility: "public", size: 12 });
      }
      if (repository === "pub/renamed-skills") {
        return json200({ id: 101, full_name: "pub/renamed-skills", private: false, visibility: "public", size: 12 });
      }
      if (repository === "pub/changed") {
        return json200({ id: 102, full_name: "pub/changed", private: false, visibility: "public", size: 12 });
      }
      if (repository === "pub/old" || repository === "pub/new") {
        return json200({ id: 201, full_name: pubOldFullName, private: false, visibility: "public", size: 12 });
      }
      if (repository === "pub/reused-name") {
        return json200({ id: reusedRepoId, full_name: "pub/reused-name", private: false, visibility: "public", size: 12 });
      }
      if (repository === "pub/novis") {
        return json200({ id: 103, full_name: "pub/novis", private: false });
      }
      if (repository === "acme/hidden") {
        return json200({
          id: 104,
          full_name: "acme/hidden",
          private: true,
          visibility: "private",
        });
      }
      if (repository === "pub/failing") {
        return new Response(JSON.stringify({ message: "Server Error" }), { status: 500 });
      }
      if (repository === "pub/limited") {
        return new Response(JSON.stringify({ message: "rate limit" }), {
          status: 403,
          headers: {
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": "1893456000",
          },
        });
      }
      if (repository === "pub/huge") {
        return json200({
          id: 105,
          full_name: "pub/huge",
          private: false,
          visibility: "public",
          size: 2_000_000,
        });
      }
      if (repository === "pub/unreadable") {
        return json200({ id: 106, private: false, visibility: "public" });
      }
      return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
    }

    const contents = /^\/repos\/([^/]+\/[^/]+)\/contents\/(.+)$/.exec(p);
    if (contents) {
      onContentsRead();
      if (contents[1]?.toLowerCase() === "pub/changed") {
        return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
      }
      const path = decodeURIComponent(contents[2]!);
      const f = fixture.files[path];
      if (!f) return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
      return json200({
        type: "file",
        encoding: "base64",
        content: b64(f.text),
        size: fileSize(f),
        sha: blobShaFor(path),
        path,
      });
    }
    throw new Error(`unexpected GitHub fetch: ${url}`);
  }) as unknown as typeof fetch;
}

/** Fake clone: write the fixture files into a fresh temp dir. Declared-size
 *  entries are padded to that many bytes so the on-disk stat matches. */
async function materializeFixtureClone(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "skill-import-test-"));
  for (const [path, f] of Object.entries(fixture.files)) {
    const abs = join(dir, path);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, f.size !== undefined ? Buffer.alloc(f.size, 0x78) : f.text);
  }
  return dir;
}

const realClone = { ...(await import("../src/wiki-gen/clone")) };

function installCloneMock(): void {
  mock.module("../src/wiki-gen/clone", () => ({
    ...realClone,
    cloneSkillFilesAtHead: async (repo: string, access: { token: string | null }) => {
      if (!realClone.isValidRepoRef(repo)) throw new Error(`invalid repo ref: ${repo}`);
      cloneTokens.push(access.token);
      const dir = await materializeFixtureClone();
      return {
        dir,
        defaultBranch: fixture.defaultBranch,
        commitSha: fixture.commitSha,
        paths: fixture.scanPaths,
        treePaths: Object.keys(fixture.files).sort(),
        skillBoundaryPaths: [],
        treeTruncated: false,
        truncated: false,
        cleanup: async () => {
          await rm(dir, { recursive: true, force: true });
        },
      };
    },
    resolveRemoteHeadSha: async (_repo: string, access: { token: string | null }) => {
      cloneTokens.push(access.token);
      return fixture.commitSha;
    },
  }));
}

let A: OrgSession;
let B: OrgSession;

beforeAll(async () => {
  process.env.GITHUB_TOKEN = "ghp_faketest_import"; // PAT path: no network for auth
  clearRepoCache();
  installGithubMock();
  installCloneMock();
  A = await createOrgSession("imp-a");
  B = await createOrgSession("imp-b");
  process.env.GITHUB_TENANT_ORG_ID = A.orgId;
  clearRepoCache();
});

afterAll(() => {
  globalThis.fetch = realFetch;
  delete process.env.GITHUB_TOKEN;
  delete process.env.GITHUB_TENANT_ORG_ID;
  clearRepoCache();
  mock.module("../src/wiki-gen/clone", () => ({ ...realClone }));
});

beforeEach(() => {
  fixture = defaultFixture();
  visibilityRequests.length = 0;
  githubRequests.length = 0;
  cloneTokens.length = 0;
  onVisibilityRead = () => {};
  onContentsRead = () => {};
  pubOldFullName = "pub/old";
  reusedRepoId = 301;
});

const DEPLOY = ".claude/skills/deploy/SKILL.md";
const LINT = "skills/lint/SKILL.md";
const BIG = "docs/big/SKILL.md";

async function beforeDeadline<T>(
  promise: Promise<T>,
  timeoutMs: number,
  description: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`timed out waiting for ${description}`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function waitUntil(
  description: string,
  check: () => Promise<boolean>,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await Bun.sleep(Math.min(10, Math.max(1, deadline - Date.now())));
  }
  throw new Error(`timed out waiting for ${description}`);
}

describe("GET /api/skills/import/scan", () => {
  test("lists SKILL.md candidates, frontmatter vs dir-name, skips oversize + non-SKILL", async () => {
    const scan = await json<any>(`/api/skills/import/scan?repo=acme/tools`, { cookies: A.cookies });
    expect(scan.status).toBe(200);
    expect(scan.body.sha).toBe("sha-1111111");

    const paths = scan.body.candidates.map((c: any) => c.path).sort();
    expect(paths).toEqual([DEPLOY, LINT]);

    const deploy = scan.body.candidates.find((c: any) => c.path === DEPLOY);
    expect(deploy.name).toBe("Deploy"); // from frontmatter
    expect(deploy.description).toBe("How we ship");
    expect(deploy.alreadyImported).toBe(false);

    const lint = scan.body.candidates.find((c: any) => c.path === LINT);
    expect(lint.name).toBe("lint"); // dir-name fallback (no frontmatter)

    // Oversize file surfaced under skipped, never as a candidate.
    expect(scan.body.skipped).toEqual([{ path: BIG, sizeBytes: 70_000, reason: "too_large" }]);
  });

  test("scans and imports a case-insensitive skill.md basename", async () => {
    const path = "skills/lower/skill.md";
    fixture.files[path] = { text: canonicalDoc("Lower case", "Keeps existing imports working") };
    fixture.scanPaths.push("skills/lower/skill.md");

    const scan = await json<any>(`/api/skills/import/scan?repo=acme/tools`, {
      cookies: A.cookies,
    });
    expect(scan.status).toBe(200);
    expect(scan.body.candidates.map((candidate: any) => candidate.path)).toContain(path);

    const imported = await json<any>(`/api/skills/import`, {
      method: "POST",
      cookies: A.cookies,
      body: { repo: "acme/tools", paths: [path] },
    });
    expect(imported.status).toBe(200);
    expect(imported.body.results).toEqual([
      expect.objectContaining({ path, action: "created" }),
    ]);
  });

  test("a malformed repo ref is a 400 before any lookup", async () => {
    const bad = await json<any>(`/api/skills/import/scan?repo=notaref`, { cookies: A.cookies });
    expect(bad.status).toBe(400);
  });

  test("an unlisted public repository can be scanned and imported", async () => {
    const publicSkill = "pub/public-skill/SKILL.md";
    fixture = {
      defaultBranch: "main",
      commitSha: "sha-public1",
      files: {
        [publicSkill]: { text: canonicalDoc("PublicSkill", "from a public repo") },
      },
      scanPaths: ["pub/public-skill/SKILL.md"],
    };
    const repo = "pub/skills";
    const scan = await json<any>(`/api/skills/import/scan?repo=${repo}`, { cookies: A.cookies });
    expect(scan.status).toBe(200);
    expect(scan.body.repo).toBe("Pub/Skills");
    expect(scan.body.candidates.map((candidate: any) => candidate.path)).toEqual([publicSkill]);

    const imported = await json<any>(`/api/skills/import`, {
      method: "POST",
      cookies: A.cookies,
      body: { repo, paths: [publicSkill] },
    });
    expect(imported.status).toBe(200);
    expect(imported.body.repo).toBe("Pub/Skills");
    expect(imported.body.results[0].action).toBe("created");

    const publicReads = githubRequests.filter(
      (request) =>
        request.path === "/repos/pub/skills" ||
        request.path.startsWith("/repos/Pub/Skills/contents/"),
    );
    expect(publicReads.map((request) => request.authorization)).toEqual([
      "Bearer ghp_faketest_import",
      "Bearer ghp_faketest_import",
      "Bearer ghp_faketest_import",
    ]);
    expect(cloneTokens).toEqual(["ghp_faketest_import", "ghp_faketest_import"]);

    const listed = await json<any>(`/api/skills/import`, {
      method: "POST",
      cookies: A.cookies,
      body: { repo: "acme/tools", paths: [publicSkill] },
    });
    expect(listed.status).toBe(200);
    const listedContents = githubRequests.filter((request) =>
      request.path.startsWith("/repos/acme/tools/contents/"),
    );
    expect(listedContents.map((request) => request.authorization)).toEqual([
      "Bearer ghp_faketest_import",
    ]);
  });

  test("a resync after a rename updates the skill imported under the old name", async () => {
    const path = "skills/renamed/SKILL.md";
    fixture.files = { [path]: { text: canonicalDoc("RenamedSkill", "before the rename") } };
    const first = await json<any>(`/api/skills/import`, {
      method: "POST",
      cookies: A.cookies,
      body: { repo: "pub/old", paths: [path] },
    });
    expect(first.body.results[0].action).toBe("created");

    pubOldFullName = "pub/new";
    fixture.files[path] = { text: canonicalDoc("RenamedSkill", "after the rename") };
    const resync = await json<any>(`/api/skills/import`, {
      method: "POST",
      cookies: A.cookies,
      body: { repo: "pub/old", paths: [path] },
    });

    expect(resync.status).toBe(200);
    expect(resync.body.repo).toBe("pub/old");
    expect(resync.body.results[0].action).toBe("updated");
    const list = await json<{ skills: Array<{ name: string }> }>(`/api/skills`, {
      cookies: A.cookies,
    });
    expect(list.body.skills.filter((skill) => skill.name === "RenamedSkill")).toHaveLength(1);
  });

  test("a renamed public repository updates the same skill and scan recognizes it", async () => {
    const path = "skills/id-rename/SKILL.md";
    fixture = {
      defaultBranch: "main",
      commitSha: "sha-id-rename-1",
      files: { [path]: { text: canonicalDoc("IdRenameSkill", "before rename") } },
      scanPaths: [path],
    };
    expect(fixture.files[path]).toBeDefined();

    const first = await json<any>(`/api/skills/import`, {
      method: "POST",
      cookies: A.cookies,
      body: { repo: "pub/skills", paths: [path] },
    });
    expect(first.status).toBe(200);
    expect(first.body.results[0].action).toBe("created");
    expect(first.body.results[0].skillId).toBeString();

    fixture.commitSha = "sha-id-rename-2";
    fixture.files[path]!.text = canonicalDoc("IdRenameSkill", "after rename");
    const renamed = await json<any>(`/api/skills/import`, {
      method: "POST",
      cookies: A.cookies,
      body: { repo: "pub/renamed-skills", paths: [path] },
    });
    expect(renamed.status).toBe(200);
    expect(renamed.body.results[0].action).toBe("updated");
    expect(renamed.body.results[0].skillId).toBe(first.body.results[0].skillId);

    const rows = await db
      .select({ id: skills.id, sourceRepo: skills.sourceRepo, sourceRepoId: skills.sourceRepoId })
      .from(skills)
      .where(and(eq(skills.orgId, A.orgId), eq(skills.sourcePath, path)));
    expect(rows).toEqual([
      { id: first.body.results[0].skillId, sourceRepo: "Pub/Skills", sourceRepoId: 101 },
    ]);

    const scan = await json<any>(`/api/skills/import/scan?repo=pub/renamed-skills`, {
      cookies: A.cookies,
    });
    expect(scan.status).toBe(200);
    expect(scan.body.candidates.find((candidate: any) => candidate.path === path)).toEqual(
      expect.objectContaining({ path, alreadyImported: true }),
    );
  });

  test("a legacy name-keyed row learns the id and then follows a rename", async () => {
    const path = "skills/legacy-adoption/SKILL.md";
    fixture = {
      defaultBranch: "main",
      commitSha: "sha-legacy-adopt-1",
      files: { [path]: { text: canonicalDoc("LegacyAdoptionSkill", "legacy content") } },
      scanPaths: [path],
    };
    expect(fixture.files[path]).toBeDefined();

    const first = await json<any>(`/api/skills/import`, {
      method: "POST",
      cookies: A.cookies,
      body: { repo: "pub/old", paths: [path] },
    });
    expect(first.body.results[0].action).toBe("created");
    const skillId = first.body.results[0].skillId as string;
    await db.update(skills).set({ sourceRepoId: null }).where(eq(skills.id, skillId));

    const adopted = await json<any>(`/api/skills/import`, {
      method: "POST",
      cookies: A.cookies,
      body: { repo: "pub/old", paths: [path] },
    });
    expect(adopted.body.results[0]).toEqual(
      expect.objectContaining({ action: "unchanged", skillId }),
    );
    const [adoptedRow] = await db
      .select({ sourceRepo: skills.sourceRepo, sourceRepoId: skills.sourceRepoId })
      .from(skills)
      .where(eq(skills.id, skillId));
    expect(adoptedRow).toEqual({ sourceRepo: "pub/old", sourceRepoId: 201 });

    pubOldFullName = "pub/new";
    fixture.commitSha = "sha-legacy-adopt-2";
    fixture.files[path]!.text = canonicalDoc("LegacyAdoptionSkill", "renamed content");
    const renamed = await json<any>(`/api/skills/import`, {
      method: "POST",
      cookies: A.cookies,
      body: { repo: "pub/new", paths: [path] },
    });
    expect(renamed.body.results[0]).toEqual(
      expect.objectContaining({ action: "updated", skillId }),
    );
  });

  test("an import waiting behind the backfill reuses the row it stamps", async () => {
    const path = "skills/locked-backfill/SKILL.md";
    fixture = {
      defaultBranch: "main",
      commitSha: "sha-locked-backfill",
      files: { [path]: { text: canonicalDoc("LockedBackfillSkill", "legacy content") } },
      scanPaths: [path],
    };
    expect(fixture.files[path]).toBeDefined();
    const first = await json<any>(`/api/skills/import`, {
      method: "POST",
      cookies: A.cookies,
      body: { repo: "pub/skills", paths: [path] },
    });
    const skillId = first.body.results[0].skillId as string;
    await db.update(skills).set({ sourceRepoId: null }).where(eq(skills.id, skillId));

    const finishBackfill = Promise.withResolvers<"commit" | "rollback">();
    const rowLocked = Promise.withResolvers<number>();
    const backfill = db.transaction(async (tx) => {
      await tx.execute(sql`
        select
          set_config('statement_timeout', '5000', true),
          set_config('lock_timeout', '5000', true)
      `);
      await tx.update(skills).set({ sourceRepoId: 101 }).where(eq(skills.id, skillId));
      const [backend] = (await tx.execute(sql`
        select pg_backend_pid()::int as pid
      `)) as unknown as Array<{ pid: number }>;
      rowLocked.resolve(Number(backend!.pid));
      const outcome = await beforeDeadline(
        finishBackfill.promise,
        5_000,
        "the backfill completion signal",
      );
      if (outcome === "rollback") throw new Error("rolling back the test backfill");
    });

    let importRequest: ReturnType<typeof json<any>> | undefined;
    let importSettled = false;
    let backfillPid: number | undefined;
    const imported = await (async () => {
      try {
        backfillPid = await beforeDeadline(
          rowLocked.promise,
          5_000,
          "the backfill row lock",
        );
        importRequest = json<any>(`/api/skills/import`, {
          method: "POST",
          cookies: A.cookies,
          body: { repo: "pub/skills", paths: [path] },
        }).finally(() => {
          importSettled = true;
        });
        await waitUntil("the import's conditional adoption to wait on the row lock", async () => {
          const [row] = await db.transaction(async (tx) => {
            await tx.execute(sql`
              select
                set_config('statement_timeout', '1000', true),
                set_config('lock_timeout', '1000', true)
            `);
            return tx.execute(sql`
              select count(*)::int as waiting
              from pg_stat_activity
              where ${backfillPid}::int = any(pg_blocking_pids(pid))
            `) as unknown as Array<{ waiting: number }>;
          });
          return Number(row?.waiting) > 0;
        });
        finishBackfill.resolve("commit");
        const [response] = await Promise.all([
          beforeDeadline(importRequest, 5_000, "the blocked import request"),
          beforeDeadline(backfill, 5_000, "the backfill transaction commit"),
        ]);
        return response;
      } finally {
        try {
          if (importRequest && !importSettled && backfillPid !== undefined) {
            await db.transaction(async (tx) => {
              await tx.execute(sql`
                select
                  set_config('statement_timeout', '1000', true),
                  set_config('lock_timeout', '1000', true)
              `);
              await tx.execute(sql`
                select pg_cancel_backend(pid)
                from pg_stat_activity
                where ${backfillPid}::int = any(pg_blocking_pids(pid))
              `);
            });
          }
        } finally {
          finishBackfill.resolve("rollback");
          await backfill.catch(() => {});
          await importRequest?.catch(() => {});
        }
      }
    })();

    expect(imported.body.results[0]).toEqual(
      expect.objectContaining({ action: "unchanged", skillId }),
    );
    const rows = await db
      .select({ id: skills.id, sourceRepoId: skills.sourceRepoId })
      .from(skills)
      .where(and(eq(skills.orgId, A.orgId), eq(skills.sourcePath, path)));
    expect(rows).toEqual([{ id: skillId, sourceRepoId: 101 }]);
  }, 15_000);

  test("a deleted legacy adoption falls through to create a replacement", async () => {
    const path = "skills/deleted-adoption/SKILL.md";
    const content = {
      name: "DeletedAdoptionSkill",
      description: "legacy content",
      sections: { overview: ["context"], procedure: [], verify: [] },
    };
    const first = await importSkillFromSource({
      orgId: A.orgId,
      sourceRepo: "Pub/Skills",
      sourceRepoId: 101,
      sourcePath: path,
      commitSha: "sha-deleted-adoption-1",
      content,
    });
    await db.update(skills).set({ sourceRepoId: null }).where(eq(skills.id, first.skillId));
    await db.delete(skills).where(eq(skills.id, first.skillId));

    const adopted = await db.transaction((tx) =>
      adoptImportedSkillSourceId(tx, {
        orgId: A.orgId,
        sourceRepo: "Pub/Skills",
        sourceRepoId: 101,
        sourcePath: path,
        legacyRowId: first.skillId,
      }),
    );
    expect(adopted).toBeUndefined();

    const replacement = await importSkillFromSource({
      orgId: A.orgId,
      sourceRepo: "Pub/Skills",
      sourceRepoId: 101,
      sourcePath: path,
      commitSha: "sha-deleted-adoption-2",
      content,
    });
    expect(replacement).toEqual(
      expect.objectContaining({ action: "created", version: 1 }),
    );
    expect(replacement.skillId).not.toBe(first.skillId);
  });

  test("a reused repository name does not match a row with a different stored id", async () => {
    const path = "skills/reused-name/SKILL.md";
    fixture = {
      defaultBranch: "main",
      commitSha: "sha-reused-1",
      files: { [path]: { text: canonicalDoc("ReusedNameSkill", "first repository") } },
      scanPaths: [path],
    };
    expect(fixture.files[path]).toBeDefined();

    const first = await json<any>(`/api/skills/import`, {
      method: "POST",
      cookies: A.cookies,
      body: { repo: "pub/reused-name", paths: [path] },
    });
    expect(first.body.results[0].action).toBe("created");

    reusedRepoId = 302;
    fixture.commitSha = "sha-reused-2";
    fixture.files[path]!.text = canonicalDoc("ReusedNameSkill", "second repository");
    const second = await json<any>(`/api/skills/import`, {
      method: "POST",
      cookies: A.cookies,
      body: { repo: "pub/reused-name", paths: [path] },
    });
    expect(second.body.results[0].action).toBe("created");
    expect(second.body.results[0].skillId).not.toBe(first.body.results[0].skillId);

    const rows = await db
      .select({ id: skills.id, sourceRepoId: skills.sourceRepoId })
      .from(skills)
      .where(and(eq(skills.orgId, A.orgId), eq(skills.sourcePath, path)))
      .orderBy(skills.sourceRepoId);
    expect(rows).toEqual([
      { id: first.body.results[0].skillId, sourceRepoId: 301 },
      { id: second.body.results[0].skillId, sourceRepoId: 302 },
    ]);
  });

  test("a listed repository without an external id keeps name-keyed behavior", async () => {
    const path = "skills/listed-no-id/SKILL.md";
    fixture = {
      defaultBranch: "main",
      commitSha: "sha-listed-no-id",
      files: { [path]: { text: canonicalDoc("ListedNoIdSkill", "legacy listing") } },
      scanPaths: [path],
    };
    expect(fixture.files[path]).toBeDefined();

    const first = await json<any>(`/api/skills/import`, {
      method: "POST",
      cookies: A.cookies,
      body: { repo: "acme/no-id", paths: [path] },
    });
    const second = await json<any>(`/api/skills/import`, {
      method: "POST",
      cookies: A.cookies,
      body: { repo: "acme/no-id", paths: [path] },
    });
    expect(first.body.results[0].action).toBe("created");
    expect(second.body.results[0]).toEqual(
      expect.objectContaining({ action: "unchanged", skillId: first.body.results[0].skillId }),
    );
    const [row] = await db
      .select({ sourceRepoId: skills.sourceRepoId })
      .from(skills)
      .where(eq(skills.id, first.body.results[0].skillId));
    expect(row).toEqual({ sourceRepoId: null });
  });

  test("a repository without explicit public visibility is forbidden", async () => {
    const scan = await json<any>(`/api/skills/import/scan?repo=pub/novis`, {
      cookies: A.cookies,
    });
    expect(scan.status).toBe(403);
    expect(scan.body.error).toBe("repository is not available to this organization");
  });

  test("a public repository whose contents become unavailable skips the file", async () => {
    const path = "skills/visibility-changed/SKILL.md";
    fixture = {
      defaultBranch: "main",
      commitSha: "sha-changed1",
      files: { [path]: { text: canonicalDoc("VisibilityChanged", "must fail closed") } },
      scanPaths: ["skills/visibility-changed/SKILL.md"],
    };

    const imported = await json<any>(`/api/skills/import`, {
      method: "POST",
      cookies: A.cookies,
      body: { repo: "pub/changed", paths: [path] },
    });

    expect(imported.status).toBe(200);
    expect(imported.body.results).toEqual([
      { path, action: "skipped", reason: "not_found" },
    ]);
    const reads = githubRequests.filter((request) => request.path.startsWith("/repos/pub/changed"));
    expect(reads.map((request) => request.authorization)).toEqual([
      "Bearer ghp_faketest_import",
      "Bearer ghp_faketest_import",
    ]);
    expect(cloneTokens).toEqual(["ghp_faketest_import"]);
  });

  test("an unlisted private repository is forbidden for scan and import", async () => {
    const scan = await json<any>(`/api/skills/import/scan?repo=acme/hidden`, {
      cookies: A.cookies,
    });
    expect(scan.status).toBe(403);
    expect(scan.body.error).toBe("repository is not available to this organization");

    const imported = await json<any>(`/api/skills/import`, {
      method: "POST",
      cookies: A.cookies,
      body: { repo: "acme/hidden", paths: [DEPLOY] },
    });
    expect(imported.status).toBe(403);
    expect(imported.body.error).toBe("repository is not available to this organization");
    expect(
      githubRequests
        .filter((request) => request.path === "/repos/acme/hidden")
        .map((request) => request.authorization),
    ).toEqual(["Bearer ghp_faketest_import", "Bearer ghp_faketest_import"]);
    expect(cloneTokens).toEqual([]);
  });

  test("a rate-limited visibility read is a 429", async () => {
    const scan = await json<any>(`/api/skills/import/scan?repo=pub/limited`, {
      cookies: A.cookies,
    });
    expect(scan.status).toBe(429);
    expect(scan.body.error).toBe(
      "GitHub's rate limit for this organization's GitHub connection was reached. Try again after 2030-01-01T00:00:00.000Z.",
    );
    expect(cloneTokens).toEqual([]);
  });

  test("an oversized public repository is a 413 before cloning", async () => {
    const scan = await json<any>(`/api/skills/import/scan?repo=pub/huge`, {
      cookies: A.cookies,
    });
    expect(scan.status).toBe(413);
    expect(scan.body.error).toBe(
      "pub/huge is too large to scan (1954 MB; the limit is 1024 MB).",
    );
    expect(cloneTokens).toEqual([]);
  });

  test("an oversized public repository can still import a single file", async () => {
    const path = "skills/huge-repo-import/SKILL.md";
    fixture = {
      defaultBranch: "main",
      commitSha: "sha-huge-import1",
      files: {
        [path]: { text: canonicalDoc("HugeRepoImport", "imports through the contents API") },
      },
      scanPaths: ["skills/huge-repo-import/SKILL.md"],
    };

    const imported = await json<any>(`/api/skills/import`, {
      method: "POST",
      cookies: A.cookies,
      body: { repo: "pub/huge", paths: [path] },
    });

    expect(imported.status).toBe(200);
    expect(imported.body.results).toEqual([
      expect.objectContaining({ path, action: "created" }),
    ]);
  });

  test("a missing unlisted repository is forbidden", async () => {
    const scan = await json<any>(`/api/skills/import/scan?repo=pub/missing`, {
      cookies: A.cookies,
    });
    expect(scan.status).toBe(403);
    expect(scan.body.error).toBe("repository is not available to this organization");
  });

  test("a GitHub failure during the visibility check is a 502", async () => {
    const scan = await json<any>(`/api/skills/import/scan?repo=pub/failing`, {
      cookies: A.cookies,
    });
    expect(scan.status).toBe(502);
    expect(scan.body.error).toBe(
      "GitHub repository visibility read failed for pub/failing: HTTP 500",
    );
  });

  test("an unreadable successful visibility response is a 502", async () => {
    const scan = await json<any>(`/api/skills/import/scan?repo=pub/unreadable`, {
      cookies: A.cookies,
    });
    expect(scan.status).toBe(502);
    expect(scan.body.error).toBe(
      "GitHub repository visibility read returned an unreadable response for pub/unreadable",
    );
  });

  test("another timer runs between files while a large repository is scanned", async () => {
    // Each file is one 64 KiB line of short URLs, just under the size cap.
    const text = "http://a ".repeat(7_281);
    const paths = Array.from({ length: 40 }, (_, index) => `skills/s${index}/SKILL.md`);
    fixture = {
      ...defaultFixture(),
      files: Object.fromEntries(paths.map((path) => [path, { text }])),
      scanPaths: paths,
    };
    const checks = spyOn(outbound, "findOutboundSends");
    // How many files the scan had checked each time the timer ran: a scan that holds the event
    // loop from its first file to its last lets the timer see only none or all of them.
    const checkedWhenTimerRan: number[] = [];
    const timer = setInterval(() => checkedWhenTimerRan.push(checks.mock.calls.length), 1);
    try {
      const scan = await json<any>(`/api/skills/import/scan?repo=acme/tools`, { cookies: A.cookies });
      expect(scan.status).toBe(200);
      expect(scan.body.candidates).toHaveLength(40);
      expect(scan.body.candidates[0].outbound).toEqual({
        hosts: ["a"],
        lines: [{ line: 1, kind: "url", host: "a" }],
        truncated: false,
      });
      expect(checks).toHaveBeenCalledTimes(40);
    } finally {
      clearInterval(timer);
      checks.mockRestore();
    }
    expect(checkedWhenTimerRan.some((checked) => checked > 0 && checked < 40)).toBe(true);
  });

  test("closing the tab stops the scan before the remaining files are checked", async () => {
    const paths = Array.from({ length: 200 }, (_, index) => `skills/closed-${index}/SKILL.md`);
    fixture = {
      ...defaultFixture(),
      files: Object.fromEntries(paths.map((path) => [path, { text: canonicalDoc("Closed", "left early") }])),
      scanPaths: paths,
    };
    const tab = new AbortController();
    const check = outbound.findOutboundSends;
    let checked = 0;
    const checks = spyOn(outbound, "findOutboundSends").mockImplementation((text: string) => {
      checked += 1;
      // The member closes the tab while the third file is checked.
      if (checked === 3) tab.abort();
      return check(text);
    });
    // A real listener, so the closed connection reaches the route as it does in production.
    const { promise: answered, resolve: answer } = Promise.withResolvers<number>();
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const response = await backend.fetch(request, { requestIP: () => ({ address: "127.0.0.1" }) });
        answer(response.status);
        return response;
      },
    });
    try {
      const client = await fetch(
        `http://127.0.0.1:${server.port}/api/skills/import/scan?repo=acme/tools`,
        { headers: { cookie: A.cookies, origin: ORIGIN }, signal: tab.signal },
      ).then(
        () => "answered",
        (error: Error) => error.name,
      );
      expect(client).toBe("AbortError");
      // The route has answered, so the scan is over: no file is checked after this.
      expect(await answered).toBe(499);
    } finally {
      checks.mockRestore();
      await server.stop(true);
    }
    expect(checked).toBeLessThan(paths.length);
  });

  test("a scan still checking files at its deadline stops with a plain 413", async () => {
    const paths = Array.from({ length: 40 }, (_, index) => `skills/slow-${index}/SKILL.md`);
    fixture = {
      ...defaultFixture(),
      files: Object.fromEntries(paths.map((path) => [path, { text: canonicalDoc("Slow", "checked slowly") }])),
      scanPaths: paths,
    };
    const realNow = Date.now;
    let offsetMs = 0;
    Date.now = () => realNow() + offsetMs;
    const check = outbound.findOutboundSends;
    let checked = 0;
    const checks = spyOn(outbound, "findOutboundSends").mockImplementation((text: string) => {
      // Each file takes 9 s on this clock: after 23 it is 207 s, after 24 it is 216 s, past 3.5 minutes.
      checked += 1;
      offsetMs += 9_000;
      return check(text);
    });
    let scan: { status: number; body: any };
    try {
      scan = await json<any>(`/api/skills/import/scan?repo=acme/tools`, { cookies: A.cookies });
    } finally {
      Date.now = realNow;
      checks.mockRestore();
    }
    expect(scan.status).toBe(413);
    expect(scan.body.error).toBe(
      "Scanning acme/tools took longer than 3.5 minutes, so it was stopped. Try again later.",
    );
    expect(checked).toBe(24);
    expect(offsetMs).toBeLessThan(255_000);
  });
});

describe("GET /api/skills/import/scan limits", () => {
  // An organization without a GitHub connection: every admitted scan is a 403
  // before any GitHub read, so a refusal can only be the limit's.
  const scanAs = (session: OrgSession) =>
    json<any>(`/api/skills/import/scan?repo=pub/skills`, { cookies: session.cookies });
  const limited = {
    status: 429,
    body: { error: "Too many repository scans in the last 10 minutes. Try again in 10 minutes." },
  };

  test("the 31st scan of a member in ten minutes is a plain 429 until the window passes", async () => {
    const member = await createOrgSession("imp-scan-member");
    for (let index = 0; index < 30; index++) expect((await scanAs(member)).status).toBe(403);

    expect(await scanAs(member)).toEqual(limited);
    expect(visibilityRequests).toEqual([]);

    const realNow = Date.now;
    Date.now = () => realNow() + 10 * 60_000 + 1;
    try {
      expect((await scanAs(member)).status).toBe(403);
    } finally {
      Date.now = realNow;
    }
  });

  test("the 101st scan of an organization is a 429 for a member under their own limit", async () => {
    const owner = await createOrgSession("imp-scan-org");
    const members = [owner];
    for (const label of ["imp-scan-org-b", "imp-scan-org-c", "imp-scan-org-d"]) {
      members.push(await joinOrg(owner, label));
    }
    // 30 + 30 + 30 + 10: each member within their own 30, the organization at 100.
    for (const [index, member] of members.entries()) {
      for (let scan = 0; scan < (index < 3 ? 30 : 10); scan++) {
        expect((await scanAs(member)).status).toBe(403);
      }
    }

    expect(await scanAs(members[3]!)).toEqual(limited);
  });
});

describe("POST /api/skills/import — created / updated / unchanged idempotency", () => {
  test("first import creates; re-import unchanged; content change updates + bumps version", async () => {
    // Use a repo name unique to this test so imported rows don't collide with others.
    const repo = "acme/idem";

    const imp1 = await json<any>(`/api/skills/import`, {
      method: "POST",
      cookies: A.cookies,
      body: { repo, paths: [DEPLOY, LINT] },
    });
    expect(imp1.status).toBe(200);
    expect(imp1.body.sha).toBe("sha-1111111");
    const a1 = Object.fromEntries(imp1.body.results.map((r: any) => [r.path, r]));
    expect(a1[DEPLOY].action).toBe("created");
    expect(a1[DEPLOY].version).toBe(1);
    expect(a1[LINT].action).toBe("created");

    // Re-import identical bytes -> every path is unchanged (idempotent).
    const imp2 = await json<any>(`/api/skills/import`, {
      method: "POST",
      cookies: A.cookies,
      body: { repo, paths: [DEPLOY, LINT] },
    });
    expect(imp2.status).toBe(200);
    for (const r of imp2.body.results) {
      expect(r.action).toBe("unchanged");
      expect(r.version).toBe(1);
    }

    // Change one file's content and advance HEAD -> that one updates to v2; the
    // untouched one stays unchanged.
    fixture.files[DEPLOY].text = canonicalDoc("Deploy", "How we ship faster");
    fixture.commitSha = "sha-2222222";
    const imp3 = await json<any>(`/api/skills/import`, {
      method: "POST",
      cookies: A.cookies,
      body: { repo, paths: [DEPLOY, LINT] },
    });
    expect(imp3.body.sha).toBe("sha-2222222");
    const a3 = Object.fromEntries(imp3.body.results.map((r: any) => [r.path, r]));
    expect(a3[DEPLOY].action).toBe("updated");
    expect(a3[DEPLOY].version).toBe(2);
    expect(a3[LINT].action).toBe("unchanged");

    // The skill row reflects the new content at version 2.
    const list = await json<{ skills: any[] }>(`/api/skills`, { cookies: A.cookies });
    const deploySkill = list.body.skills.find((s) => s.name === "Deploy");
    expect(deploySkill.current_version).toBe(2);
    expect(deploySkill.description).toBe("How we ship faster");

    // Scan now marks the imported paths as alreadyImported for this org.
    const scan = await json<any>(`/api/skills/import/scan?repo=${repo}`, { cookies: A.cookies });
    const deployC = scan.body.candidates.find((c: any) => c.path === DEPLOY);
    expect(deployC.alreadyImported).toBe(true);
  });

  test("oversize is skipped and an unknown path is not_found", async () => {
    const imp = await json<any>(`/api/skills/import`, {
      method: "POST",
      cookies: A.cookies,
      body: { repo: "acme/skip", paths: [BIG, "nope/SKILL.md"] },
    });
    expect(imp.status).toBe(200);
    const byPath = Object.fromEntries(imp.body.results.map((r: any) => [r.path, r]));
    expect(byPath[BIG]).toMatchObject({ action: "skipped", reason: "too_large" });
    expect(byPath["nope/SKILL.md"]).toMatchObject({ action: "skipped", reason: "not_found" });
  });

  test("empty paths and malformed repo are 400", async () => {
    const noPaths = await json<any>(`/api/skills/import`, {
      method: "POST",
      cookies: A.cookies,
      body: { repo: "pub/skills", paths: [] },
    });
    expect(noPaths.status).toBe(400);
    expect(visibilityRequests).toEqual([]);
    const badRepo = await json<any>(`/api/skills/import`, {
      method: "POST",
      cookies: A.cookies,
      body: { repo: "bogus", paths: [DEPLOY] },
    });
    expect(badRepo.status).toBe(400);
  });
});

describe("POST /api/skills/import bounds", () => {
  const contentsReads = () =>
    githubRequests.filter((request) => request.path.includes("/contents/"));
  const importedNames = async (): Promise<string[]> => {
    const list = await json<{ skills: Array<{ name: string }> }>(`/api/skills`, {
      cookies: A.cookies,
    });
    return list.body.skills.map((skill) => skill.name);
  };

  test("1,001 paths are refused before any file read; 1,000 are read", async () => {
    const paths = Array.from({ length: 1001 }, (_, index) => `skills/bound-${index}/SKILL.md`);
    const over = await json<any>(`/api/skills/import`, {
      method: "POST",
      cookies: A.cookies,
      body: { repo: "pub/skills", paths },
    });
    expect(over.status).toBe(413);
    expect(over.body.error).toBe("Import at most 1000 skills at a time (this request has 1001).");
    expect(contentsReads()).toEqual([]);
    expect(cloneTokens).toEqual([]);

    const atCap = await json<any>(`/api/skills/import`, {
      method: "POST",
      cookies: A.cookies,
      body: { repo: "pub/skills", paths: paths.slice(0, 1000) },
    });
    expect(atCap.status).toBe(200);
    expect(atCap.body.results).toHaveLength(1000);
    expect(contentsReads()).toHaveLength(1000);
  });

  test("files over the byte cap are refused and nothing is imported", async () => {
    const small = "skills/bytes-small/SKILL.md";
    const largeA = "skills/bytes-large-a/SKILL.md";
    const largeB = "skills/bytes-large-b/SKILL.md";
    fixture.files = {
      [small]: { text: canonicalDoc("BytesCapSmall", "read before the cap") },
      [largeA]: { text: "x", size: 70 * 1024 * 1024 },
      [largeB]: { text: "x", size: 70 * 1024 * 1024 },
    };

    const imported = await json<any>(`/api/skills/import`, {
      method: "POST",
      cookies: A.cookies,
      body: { repo: "pub/skills", paths: [small, largeA, largeB] },
    });

    expect(imported.status).toBe(413);
    expect(imported.body.error).toBe(
      "The selected skill files total more than 128 MB, so nothing was imported. Select fewer skills and try again.",
    );
    expect(await importedNames()).not.toContain("BytesCapSmall");
  });

  /** Advance Date.now on every GitHub visibility check and contents read while
   *  `run` runs; returns its result and the simulated time it took. */
  const withGithubClock = async <T>(
    steps: { visibilityMs?: number; readMs: number },
    run: () => Promise<T>,
  ): Promise<{ result: T; elapsedMs: number }> => {
    const realNow = Date.now;
    let offsetMs = 0;
    Date.now = () => realNow() + offsetMs;
    onVisibilityRead = () => {
      offsetMs += steps.visibilityMs ?? 0;
    };
    onContentsRead = () => {
      offsetMs += steps.readMs;
    };
    try {
      return { result: await run(), elapsedMs: offsetMs };
    } finally {
      Date.now = realNow;
    }
  };
  const deadlineMessage =
    "Reading the selected skills from GitHub took longer than 3.5 minutes, so nothing was imported. Select fewer skills and try again.";

  test("a read that ends past the deadline imports nothing", async () => {
    const paths = ["a", "b"].map((name) => `skills/deadline-${name}/SKILL.md`);
    fixture.files = Object.fromEntries(
      paths.map((path, index) => [path, { text: canonicalDoc(`DeadlineSkill${index}`, "slow") }]),
    );
    // Each read takes 150 s on this clock: the second ends at 300 s, past 3.5 minutes.
    const { result: imported } = await withGithubClock({ readMs: 150_000 }, () =>
      json<any>(`/api/skills/import`, {
        method: "POST",
        cookies: A.cookies,
        body: { repo: "pub/skills", paths },
      }),
    );

    expect(imported.status).toBe(413);
    expect(imported.body.error).toBe(deadlineMessage);
    expect(contentsReads()).toHaveLength(2);
    expect((await importedNames()).filter((name) => name.startsWith("DeadlineSkill"))).toEqual([]);
  });

  test("the deadline counts from the request, so a slow one is refused well inside 255 s", async () => {
    const paths = Array.from({ length: 40 }, (_, index) => `skills/slow-read-${index}/SKILL.md`);
    // The visibility check and every read take 7.9 s, just under their 8 s timeout.
    const { result: imported, elapsedMs } = await withGithubClock(
      { visibilityMs: 7_900, readMs: 7_900 },
      () =>
        json<any>(`/api/skills/import`, {
          method: "POST",
          cookies: A.cookies,
          body: { repo: "pub/skills", paths },
        }),
    );

    expect(imported.status).toBe(413);
    expect(imported.body.error).toBe(deadlineMessage);
    expect(elapsedMs).toBeLessThanOrEqual(240_000);
  });

  test("542 reads at 350 ms each finish inside the deadline", async () => {
    const paths = Array.from({ length: 542 }, (_, index) => `skills/large-repo-${index}/SKILL.md`);
    fixture.files = Object.fromEntries(
      paths.map((path, index) => [
        path,
        { text: canonicalDoc(`LargeRepoSkill${index}`, `large repository skill ${index}`) },
      ]),
    );
    const { result: imported } = await withGithubClock({ readMs: 350 }, () =>
      json<any>(`/api/skills/import`, {
        method: "POST",
        cookies: A.cookies,
        body: { repo: "pub/skills", paths },
      }),
    );

    expect(imported.status).toBe(200);
    expect(imported.body.results).toHaveLength(542);
    expect(contentsReads()).toHaveLength(542);
    for (const result of imported.body.results) expect(result.action).toBe("created");
  });
});

describe("org isolation", () => {
  test("only the organization owning the GitHub connection can scan or import", async () => {
    fixture = {
      defaultBranch: "main",
      commitSha: "sha-iso1",
      files: { "pkg/iso/SKILL.md": { text: canonicalDoc("IsoSkill", "only A at first") } },
      scanPaths: ["pkg/iso/SKILL.md"],
    };
    const repo = "iso/repo";
    const P = "pkg/iso/SKILL.md";

    const impA = await json<any>(`/api/skills/import`, {
      method: "POST",
      cookies: A.cookies,
      body: { repo, paths: [P] },
    });
    expect(impA.body.results[0].action).toBe("created");

    // A sees the skill; B does not.
    const listA = await json<{ skills: any[] }>(`/api/skills`, { cookies: A.cookies });
    expect(listA.body.skills.some((s) => s.name === "IsoSkill")).toBe(true);
    const listB = await json<{ skills: any[] }>(`/api/skills`, { cookies: B.cookies });
    expect(listB.body.skills.some((s) => s.name === "IsoSkill")).toBe(false);

    // The shared deployment credential belongs to A. B cannot use it as a
    // cross-tenant repository oracle or import source.
    const scanB = await json<any>(`/api/skills/import/scan?repo=${repo}`, { cookies: B.cookies });
    expect(scanB.status).toBe(403);

    const impB = await json<any>(`/api/skills/import`, {
      method: "POST",
      cookies: B.cookies,
      body: { repo, paths: [P] },
    });
    expect(impB.status).toBe(403);
  });

  test("an org without a GitHub connection cannot probe a public repository", async () => {
    const scan = await json<any>(`/api/skills/import/scan?repo=pub/skills`, {
      cookies: B.cookies,
    });
    expect(scan.status).toBe(403);
    expect(scan.body.error).toBe("repository is not available to this organization");
    expect(visibilityRequests).toEqual([]);
  });
});
