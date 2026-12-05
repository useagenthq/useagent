import { DiscoveryError } from "../github/discovery";

export interface SourceRepoIdBackfillRow {
  id: string;
  sourcePath: string | null;
}

export interface SourceRepoIdBackfillGroup {
  orgId: string;
  sourceRepo: string;
  rows: SourceRepoIdBackfillRow[];
}

export interface SourceRepoIdBackfillDependencies {
  repositoryIdByName(repo: string, orgId: string): Promise<number | null>;
  conflictingRowIds(
    group: SourceRepoIdBackfillGroup,
    repositoryId: number,
  ): Promise<ReadonlySet<string>>;
  stampRows(
    group: SourceRepoIdBackfillGroup,
    repositoryId: number,
    eligibleRowIds: readonly string[],
  ): Promise<ReadonlySet<string>>;
}

export interface SourceRepoIdBackfillResult {
  status: "stamped" | "not_found" | "rate_limited" | "failed";
  rowCount: number;
  repositoryId: number | null;
  stampedRowIds: string[];
  skippedRowIds: string[];
  error: string | null;
  stop: boolean;
}

export interface SourceRepoIdBackfillSummaryGroup {
  rowCount: number;
}

export interface SourceRepoIdBackfillSummary {
  stamped: number;
  skipped: number;
  notFound: number;
  failed: number;
  notReached: number;
  unsuccessful: boolean;
}

/** Summarize the processed prefix and account for every row after a stop. */
export function summarizeSourceRepoIdBackfill(
  groups: readonly SourceRepoIdBackfillSummaryGroup[],
  results: readonly SourceRepoIdBackfillResult[],
): SourceRepoIdBackfillSummary {
  if (results.length > groups.length) {
    throw new Error("backfill results cannot outnumber groups");
  }

  let stamped = 0;
  let skipped = 0;
  let notFound = 0;
  let failed = 0;
  let hadFailure = false;
  for (let index = 0; index < results.length; index += 1) {
    const result = results[index]!;
    const rowCount = result.rowCount;
    if (result.status === "stamped") {
      stamped += result.stampedRowIds.length;
      skipped += result.skippedRowIds.length;
    } else if (result.status === "not_found") {
      notFound += rowCount;
    } else {
      failed += rowCount;
      hadFailure = true;
    }
  }
  const notReached = groups
    .slice(results.length)
    .reduce((total, group) => total + group.rowCount, 0);
  return {
    stamped,
    skipped,
    notFound,
    failed,
    notReached,
    unsuccessful: hadFailure || notReached > 0,
  };
}

/** Decide and apply one repository-name backfill. All effects are injected so
 * the stop, continue, and per-row conflict rules are testable without a DB. */
export async function backfillSourceRepoIdGroup(
  group: SourceRepoIdBackfillGroup,
  dependencies: SourceRepoIdBackfillDependencies,
): Promise<SourceRepoIdBackfillResult> {
  try {
    const repositoryId = await dependencies.repositoryIdByName(group.sourceRepo, group.orgId);
    if (repositoryId === null) {
      return {
        status: "not_found",
        rowCount: group.rows.length,
        repositoryId: null,
        stampedRowIds: [],
        skippedRowIds: [],
        error: null,
        stop: false,
      };
    }

    const conflicts = await dependencies.conflictingRowIds(group, repositoryId);
    const sourcePathCounts = new Map<string | null, number>();
    for (const row of group.rows) {
      sourcePathCounts.set(row.sourcePath, (sourcePathCounts.get(row.sourcePath) ?? 0) + 1);
    }
    const duplicateRowIds = new Set(
      group.rows
        .filter((row) => (sourcePathCounts.get(row.sourcePath) ?? 0) > 1)
        .map((row) => row.id),
    );
    const eligibleRowIds = group.rows
      .filter((row) => !duplicateRowIds.has(row.id) && !conflicts.has(row.id))
      .map((row) => row.id);
    const stamped =
      eligibleRowIds.length === 0
        ? new Set<string>()
        : await dependencies.stampRows(group, repositoryId, eligibleRowIds);
    const skippedRowIds = group.rows
      .filter(
        (row) =>
          duplicateRowIds.has(row.id) || conflicts.has(row.id) || !stamped.has(row.id),
      )
      .map((row) => row.id);
    return {
      status: "stamped",
      rowCount: group.rows.length,
      repositoryId,
      stampedRowIds: eligibleRowIds.filter((id) => stamped.has(id)),
      skippedRowIds,
      error: null,
      stop: false,
    };
  } catch (error) {
    const rateLimited = error instanceof DiscoveryError && error.kind === "rate_limited";
    return {
      status: rateLimited ? "rate_limited" : "failed",
      rowCount: group.rows.length,
      repositoryId: null,
      stampedRowIds: [],
      skippedRowIds: [],
      error: error instanceof Error ? error.message : "unknown error",
      stop: rateLimited,
    };
  }
}
