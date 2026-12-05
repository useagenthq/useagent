/**
 * Backfill stable GitHub repository ids onto skills imported before the id was
 * stored. GitHub follows old repository names after a rename, so this also
 * repairs repositories renamed before the upgrade. Idempotent and safe to
 * re-run: only null ids are considered, and conflicting (id, path) rows and
 * duplicate source paths are skipped and reported. Exit code 0 means there
 * were no errors. Skipped rows (clashes or duplicate paths) and repositories
 * that are not found are reported in the summary and stay on the name key.
 *
 * Usage:
 *   bun run backend/scripts/backfill-skill-source-repo-ids.ts
 */
import { and, count, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { resolveGithubRepositoryAccess } from "../src/github/auth";
import { repositoryIdByName } from "../src/github/discovery";
import { client, db } from "../src/db/client";
import { skills } from "../src/db/schema";
import {
  backfillSourceRepoIdGroup,
  summarizeSourceRepoIdBackfill,
  type SourceRepoIdBackfillGroup,
  type SourceRepoIdBackfillResult,
} from "../src/skills/source-repo-id-backfill";

let groups: Array<{ orgId: string; sourceRepo: string; rowCount: number }> = [];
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

const results: SourceRepoIdBackfillResult[] = [];

try {
  groups = (await db
    .select({
      orgId: skills.orgId,
      sourceRepo: skills.sourceRepo,
      rowCount: count(),
    })
    .from(skills)
    .where(and(isNotNull(skills.sourceRepo), isNull(skills.sourceRepoId)))
    .groupBy(skills.orgId, skills.sourceRepo))
    .filter((group): group is typeof group & { sourceRepo: string } => group.sourceRepo !== null);

  console.log(`[source-repo-id-backfill] checking ${groups.length} repository name(s)...`);
  for (const candidate of groups) {
    let group: SourceRepoIdBackfillGroup;
    try {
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
      group = {
        orgId: candidate.orgId,
        sourceRepo: candidate.sourceRepo,
        rows,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "unknown error";
      results.push({
        status: "failed",
        rowCount: candidate.rowCount,
        repositoryId: null,
        stampedRowIds: [],
        skippedRowIds: [],
        error: message,
        stop: true,
      });
      console.error(
        `[source-repo-id-backfill] ${candidate.orgId} ${candidate.sourceRepo}: ${message}`,
      );
      break;
    }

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
    results.push(result);

    const label = `${group.orgId} ${group.sourceRepo}`;
    if (result.status === "not_found") {
      console.warn(`[source-repo-id-backfill] ${label}: not found; left ${group.rows.length} row(s) null`);
      continue;
    }
    if (result.status === "failed" || result.status === "rate_limited") {
      console.error(`[source-repo-id-backfill] ${label}: ${result.error}`);
      if (result.stop) {
        console.error("[source-repo-id-backfill] stopping because GitHub is rate limited");
        break;
      }
      continue;
    }

    console.log(
      `[source-repo-id-backfill] ${label}: id=${result.repositoryId} ` +
        `stamped=${result.stampedRowIds.length} skipped=${result.skippedRowIds.length}`,
    );
  }
} catch (error) {
  console.error(
    `[source-repo-id-backfill] ${error instanceof Error ? error.message : "unknown error"}`,
  );
  process.exitCode = 1;
} finally {
  try {
    const summary = summarizeSourceRepoIdBackfill(groups, results);
    console.log(
      `[source-repo-id-backfill] done: stamped=${summary.stamped} skipped=${summary.skipped} ` +
        `not_found=${summary.notFound} failed=${summary.failed} not_reached=${summary.notReached}`,
    );
    if (summary.unsuccessful) process.exitCode = 1;
  } finally {
    await client.end({ timeout: 5 });
  }
}
