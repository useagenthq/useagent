/**
 * Backfill stable GitHub repository ids onto skills imported before the id was
 * stored. GitHub follows old repository names after a rename, so this also
 * repairs repositories renamed before the upgrade. Idempotent and safe to
 * re-run: only null ids are considered, and conflicting (id, path) rows and
 * duplicate source paths are skipped and reported.
 *
 * Usage:
 *   bun run backend/scripts/backfill-skill-source-repo-ids.ts
 */
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { resolveGithubRepositoryAccess } from "../src/github/auth";
import { repositoryIdByName } from "../src/github/discovery";
import { client, db } from "../src/db/client";
import { skills } from "../src/db/schema";
import {
  backfillSourceRepoIdGroup,
  type SourceRepoIdBackfillGroup,
} from "../src/skills/source-repo-id-backfill";

const groups = await db
  .selectDistinct({ orgId: skills.orgId, sourceRepo: skills.sourceRepo })
  .from(skills)
  .where(and(isNotNull(skills.sourceRepo), isNull(skills.sourceRepoId)));
const accessByOrg = new Map<
  string,
  ReturnType<typeof resolveGithubRepositoryAccess>
>();

function accessForOrg(orgId: string): ReturnType<typeof resolveGithubRepositoryAccess> {
  let access = accessByOrg.get(orgId);
  if (!access) {
    access = resolveGithubRepositoryAccess(orgId);
    accessByOrg.set(orgId, access);
  }
  return access;
}

let stamped = 0;
let skipped = 0;
let missing = 0;
let failed = 0;

console.log(`[source-repo-id-backfill] checking ${groups.length} repository name(s)...`);
for (const candidate of groups) {
  if (!candidate.sourceRepo) continue;
  const rows = await db
    .select({ id: skills.id, sourcePath: skills.sourcePath })
    .from(skills)
    .where(
      and(
        eq(skills.orgId, candidate.orgId),
        eq(skills.sourceRepo, candidate.sourceRepo),
        isNull(skills.sourceRepoId),
      ),
    );
  const group: SourceRepoIdBackfillGroup = {
    orgId: candidate.orgId,
    sourceRepo: candidate.sourceRepo,
    rows,
  };
  const result = await backfillSourceRepoIdGroup(group, {
    repositoryIdByName: async (repo, orgId) =>
      repositoryIdByName(repo, await accessForOrg(orgId)),
    conflictingRowIds: async (current, repositoryId) => {
      if (current.rows.length === 0) return new Set();
      const ids = sql.join(current.rows.map((row) => sql`${row.id}::uuid`), sql`, `);
      const conflicts = (await db.execute(sql`
        SELECT target.id
        FROM skills AS target
        WHERE target.id IN (${ids})
          AND EXISTS (
            SELECT 1
            FROM skills AS existing
            WHERE existing.org_id = target.org_id
              AND existing.source_repo_id = ${repositoryId}
              AND existing.source_path IS NOT DISTINCT FROM target.source_path
              AND existing.id <> target.id
          )
      `)) as unknown as Array<{ id: string }>;
      return new Set(conflicts.map((row) => row.id));
    },
    stampRows: async (current, repositoryId, eligibleRowIds) => {
      const ids = sql.join(eligibleRowIds.map((id) => sql`${id}::uuid`), sql`, `);
      const updated = (await db.execute(sql`
        UPDATE skills AS target
        SET source_repo_id = ${repositoryId}
        WHERE target.org_id = ${current.orgId}
          AND target.source_repo = ${current.sourceRepo}
          AND target.source_repo_id IS NULL
          AND target.id IN (${ids})
          AND NOT EXISTS (
            SELECT 1
            FROM skills AS existing
            WHERE existing.org_id = target.org_id
              AND existing.source_repo_id = ${repositoryId}
              AND existing.source_path IS NOT DISTINCT FROM target.source_path
              AND existing.id <> target.id
          )
        RETURNING target.id
      `)) as unknown as Array<{ id: string }>;
      return new Set(updated.map((row) => row.id));
    },
  });

  const label = `${group.orgId} ${group.sourceRepo}`;
  if (result.status === "not_found") {
    missing += group.rows.length;
    console.warn(`[source-repo-id-backfill] ${label}: not found; left ${group.rows.length} row(s) null`);
    continue;
  }
  if (result.status === "failed" || result.status === "rate_limited") {
    failed += group.rows.length;
    console.error(`[source-repo-id-backfill] ${label}: ${result.error}`);
    if (result.stop) {
      console.error("[source-repo-id-backfill] stopping because GitHub is rate limited");
      break;
    }
    continue;
  }

  stamped += result.stampedRowIds.length;
  skipped += result.skippedRowIds.length;
  console.log(
    `[source-repo-id-backfill] ${label}: id=${result.repositoryId} ` +
      `stamped=${result.stampedRowIds.length} skipped=${result.skippedRowIds.length}`,
  );
}

console.log(
  `[source-repo-id-backfill] done: stamped=${stamped} skipped=${skipped} ` +
    `not_found=${missing} failed=${failed}`,
);
await client.end({ timeout: 5 });
