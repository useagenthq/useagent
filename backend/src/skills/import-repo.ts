import { and, asc, eq, isNotNull, isNull, or, sql } from "drizzle-orm";
import { db, type Executor } from "../db/client";
import { skillRevisions, skills, type SkillKind } from "../db/schema";
import { syncSkillToContextIndex } from "../context/projector";
import { formatSkillMarkdown, hashSkillContent, type SkillContent } from "./format";
import { getSkillForOrg, type SkillRecord } from "./repo";

// ---------------------------------------------------------------------------
// Source-keyed data access for GitHub-imported skills. A skill imported from a
// repo is identified by (org_id, source_repo_id, source_path) when GitHub's id
// is known, with the name key retained for legacy rows without an id. The
// re-import resolves the same row regardless of a display-name collision. The
// skill's `name` is the stable, org-unique identity fixed at first import; the
// TRACKED content is description + sections. Re-import compares the newly parsed
// content (rendered under the stable name) against the current revision's hash:
// unchanged -> no-op; changed -> append an immutable revision, bump the version,
// and advance source_sha to the commit read. Mirrors the create/edit atomicity
// of src/skills/repo.ts, keyed by source instead of by name/id.
// ---------------------------------------------------------------------------

export interface ImportUpsertOutcome {
  action: "created" | "updated" | "unchanged";
  skillId: string;
  version: number;
}

/** Append an immutable revision row (inside a tx). The rendered SKILL.md hash is
 *  the addressable identity `skill.loaded` reports and re-imports compare on. */
async function writeRevision(
  exec: Executor,
  skillId: string,
  version: number,
  kind: SkillKind,
  content: SkillContent,
): Promise<void> {
  await exec.insert(skillRevisions).values({
    skillId,
    version,
    kind,
    name: content.name,
    description: content.description,
    sections: content.sections,
    contentHash: hashSkillContent(formatSkillMarkdown(content)),
  });
}

/** The set of source paths already imported from `repo` into this org — powers
 *  the scan's `alreadyImported` flag in one query. */
export async function listImportedPaths(
  orgId: string,
  repo: string,
  sourceRepoId: number | null,
): Promise<Set<string>> {
  const rows = await db
    .select({ path: skills.sourcePath })
    .from(skills)
    .where(
      and(
        eq(skills.orgId, orgId),
        sourceRepoId === null
          ? eq(skills.sourceRepo, repo)
          : or(
              eq(skills.sourceRepoId, sourceRepoId),
              and(eq(skills.sourceRepo, repo), isNull(skills.sourceRepoId)),
            ),
        isNotNull(skills.sourcePath),
      ),
    );
  return new Set(rows.map((r) => r.path).filter((p): p is string => Boolean(p)));
}

/** Create a new imported skill + its version-1 revision, assigning the first
 *  org-unique name from a small deterministic ladder (bare source name, then
 *  qualified by repo / path / short sha). Runs inside the caller's tx. */
async function createImportedSkill(
  tx: Executor,
  input: {
    orgId: string;
    sourceRepo: string;
    sourceRepoId: number | null;
    sourcePath: string;
    commitSha: string;
    content: SkillContent;
  },
): Promise<SkillRecord> {
  const base = input.content.name.trim() || input.sourcePath;
  const repoName = input.sourceRepo.split("/")[1] ?? input.sourceRepo;
  const candidateNames = [
    base,
    `${base} (${repoName})`,
    `${base} (${input.sourcePath})`,
    `${base} (${input.commitSha.slice(0, 7)})`,
  ];

  for (const name of candidateNames) {
    const content: SkillContent = {
      name,
      description: input.content.description,
      sections: input.content.sections,
    };
    const [row] = await tx
      .insert(skills)
      .values({
        orgId: input.orgId,
        name,
        kind: "skill",
        description: content.description,
        tags: [],
        sections: content.sections,
        currentVersion: 1,
        sourceRepo: input.sourceRepo,
        sourceRepoId: input.sourceRepoId,
        sourcePath: input.sourcePath,
        sourceSha: input.commitSha,
      })
      .onConflictDoNothing({ target: [skills.orgId, skills.name] })
      .returning();
    if (row) {
      await writeRevision(tx, row.id, 1, "skill", content);
      return row;
    }
  }
  throw new Error(
    `could not assign a unique name for imported skill ${input.sourceRepo}/${input.sourcePath}`,
  );
}

/**
 * Adopt a legacy name-keyed row after the known-id lookup selected it. The
 * conditional update can lose to the repository-id backfill; in that case the
 * id-keyed re-read resolves the row that won instead of creating a duplicate.
 * If the selected row disappeared or changed to another id, return undefined
 * so the caller can create the requested source identity.
 */
export async function adoptImportedSkillSourceId(
  tx: Executor,
  input: {
    orgId: string;
    sourceRepo: string;
    sourceRepoId: number;
    sourcePath: string;
    legacyRowId: string;
  },
): Promise<typeof skills.$inferSelect | undefined> {
  const [adopted] = await tx
    .update(skills)
    .set({ sourceRepoId: input.sourceRepoId })
    .where(and(eq(skills.id, input.legacyRowId), isNull(skills.sourceRepoId)))
    .returning();
  if (adopted) return adopted;

  const [existing] = await tx
    .select()
    .from(skills)
    .where(
      and(
        eq(skills.orgId, input.orgId),
        eq(skills.sourceRepoId, input.sourceRepoId),
        eq(skills.sourcePath, input.sourcePath),
      ),
    )
    .orderBy(asc(skills.createdAt), asc(skills.id))
    .limit(1);
  return existing;
}

/**
 * Upsert a skill from its GitHub source, atomically. Resolves the existing row
 * by stable repository id and path when known, falling back to the legacy
 * repository name only for rows without an id. It creates the row (kind
 * "skill") with a v1 revision when
 * absent, appends a new revision + advances source_sha when the parsed content
 * differs from the current revision, and is a pure no-op when unchanged.
 */
export async function importSkillFromSource(input: {
  orgId: string;
  sourceRepo: string;
  sourceRepoId: number | null;
  sourcePath: string;
  commitSha: string;
  content: SkillContent;
}): Promise<ImportUpsertOutcome> {
  const { orgId, sourceRepo, sourceRepoId, sourcePath, commitSha, content } = input;
  const outcome = await db.transaction(async (tx) => {
    let existing: typeof skills.$inferSelect | undefined;
    if (sourceRepoId !== null) {
      [existing] = await tx
        .select()
        .from(skills)
        .where(
          and(
            eq(skills.orgId, orgId),
            eq(skills.sourcePath, sourcePath),
            or(
              eq(skills.sourceRepoId, sourceRepoId),
              and(eq(skills.sourceRepo, sourceRepo), isNull(skills.sourceRepoId)),
            ),
          ),
        )
        .orderBy(
          sql`CASE WHEN ${skills.sourceRepoId} = ${sourceRepoId} THEN 0 ELSE 1 END`,
          asc(skills.createdAt),
          asc(skills.id),
        )
        .limit(1);
      if (existing?.sourceRepoId === null) {
        existing = await adoptImportedSkillSourceId(tx, {
          orgId,
          sourceRepo,
          sourceRepoId,
          sourcePath,
          legacyRowId: existing.id,
        });
      }
    } else {
      [existing] = await tx
        .select()
        .from(skills)
        .where(
          and(
            eq(skills.orgId, orgId),
            eq(skills.sourceRepo, sourceRepo),
            eq(skills.sourcePath, sourcePath),
          ),
        )
        .orderBy(asc(skills.createdAt), asc(skills.id))
        .limit(1);
    }

    if (existing) {
      // Name stays fixed (org-unique identity); description + sections track source.
      const nextContent: SkillContent = {
        name: existing.name,
        description: content.description,
        sections: content.sections,
      };
      const nextHash = hashSkillContent(formatSkillMarkdown(nextContent));
      const [curRev] = await tx
        .select({ hash: skillRevisions.contentHash })
        .from(skillRevisions)
        .where(
          and(
            eq(skillRevisions.skillId, existing.id),
            eq(skillRevisions.version, existing.currentVersion),
          ),
        )
        .limit(1);
      if (curRev && curRev.hash === nextHash) {
        return {
          action: "unchanged" as const,
          skillId: existing.id,
          version: existing.currentVersion,
        };
      }
      const nextVersion = existing.currentVersion + 1;
      await tx
        .update(skills)
        .set({
          description: nextContent.description,
          sections: nextContent.sections,
          currentVersion: nextVersion,
          sourceSha: commitSha,
          updatedAt: new Date(),
        })
        .where(eq(skills.id, existing.id));
      await writeRevision(tx, existing.id, nextVersion, existing.kind, nextContent);
      return { action: "updated" as const, skillId: existing.id, version: nextVersion };
    }

    const created = await createImportedSkill(tx, {
      orgId,
      sourceRepo,
      sourceRepoId,
      sourcePath,
      commitSha,
      content,
    });
    return { action: "created" as const, skillId: created.id, version: 1 };
  });

  // Best-effort: project a created/updated imported skill into the unified
  // context index (unchanged/protected are no-ops). Fetch the committed row so
  // the projection reflects the exact stored content + current version. A
  // projection failure is logged inside the helper and never fails the import.
  if (outcome.action === "created" || outcome.action === "updated") {
    const row = await getSkillForOrg(orgId, outcome.skillId).catch(() => null);
    if (row) {
      await syncSkillToContextIndex({
        id: row.id,
        orgId: row.orgId,
        kind: row.kind,
        name: row.name,
        description: row.description,
        tags: row.tags,
        sections: row.sections,
        currentVersion: row.currentVersion,
      });
    }
  }
  return outcome;
}
