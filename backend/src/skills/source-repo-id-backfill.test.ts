import { describe, expect, test } from "bun:test";
import { DiscoveryError } from "../github/discovery";
import {
  backfillSourceRepoIdGroup,
  summarizeSourceRepoIdBackfill,
  type SourceRepoIdBackfillDependencies,
  type SourceRepoIdBackfillGroup,
} from "./source-repo-id-backfill";

const group: SourceRepoIdBackfillGroup = {
  orgId: "org-1",
  sourceRepo: "acme/old-name",
  rows: [
    { id: "row-1", sourcePath: "skills/one/SKILL.md" },
    { id: "row-2", sourcePath: "skills/two/SKILL.md" },
  ],
};

function dependencies(
  overrides: Partial<SourceRepoIdBackfillDependencies> = {},
): SourceRepoIdBackfillDependencies {
  return {
    repositoryIdByName: async () => 101,
    conflictingRowIds: async () => new Set(),
    stampRows: async (_group, _repositoryId, ids) => new Set(ids),
    ...overrides,
  };
}

describe("source repository id backfill", () => {
  test("summarizes failures and rows not reached after a rate-limit stop", () => {
    const rateLimited = {
      status: "rate_limited" as const,
      rowCount: 4,
      repositoryId: null,
      stampedRowIds: [],
      skippedRowIds: [],
      error: "limited",
      stop: true,
    };
    const summary = summarizeSourceRepoIdBackfill(
      [{ rowCount: 2 }, { rowCount: 3 }, { rowCount: 5 }],
      [
        {
          status: "stamped",
          rowCount: 2,
          repositoryId: 101,
          stampedRowIds: ["one"],
          skippedRowIds: ["two"],
          error: null,
          stop: false,
        },
        rateLimited,
      ],
    );

    expect(summary).toEqual({
      stamped: 1,
      skipped: 1,
      notFound: 0,
      failed: 4,
      notReached: 5,
      unsuccessful: true,
    });
  });

  test("stamps every eligible legacy row when GitHub returns an id", async () => {
    const calls: string[][] = [];
    const result = await backfillSourceRepoIdGroup(
      group,
      dependencies({
        stampRows: async (_candidate, repositoryId, ids) => {
          expect(repositoryId).toBe(101);
          calls.push([...ids]);
          return new Set(ids);
        },
      }),
    );

    expect(calls).toEqual([["row-1", "row-2"]]);
    expect(result).toEqual({
      status: "stamped",
      rowCount: 2,
      repositoryId: 101,
      stampedRowIds: ["row-1", "row-2"],
      skippedRowIds: [],
      error: null,
      stop: false,
    });
  });

  test("leaves rows null when the old repository name returns 404", async () => {
    let stamped = false;
    const result = await backfillSourceRepoIdGroup(
      group,
      dependencies({
        repositoryIdByName: async () => null,
        stampRows: async () => {
          stamped = true;
          return new Set();
        },
      }),
    );

    expect(stamped).toBe(false);
    expect(result.status).toBe("not_found");
    expect(result.stop).toBe(false);
  });

  test("stops on a GitHub rate limit", async () => {
    const result = await backfillSourceRepoIdGroup(
      group,
      dependencies({
        repositoryIdByName: async () => {
          throw new DiscoveryError("limited", "rate_limited");
        },
      }),
    );

    expect(result).toMatchObject({ status: "rate_limited", error: "limited", stop: true });
  });

  test("skips a row whose repository id and source path already exist", async () => {
    const result = await backfillSourceRepoIdGroup(
      group,
      dependencies({
        conflictingRowIds: async () => new Set(["row-1"]),
      }),
    );

    expect(result.stampedRowIds).toEqual(["row-2"]);
    expect(result.skippedRowIds).toEqual(["row-1"]);
  });

  test("skips every row with a duplicate source path and stamps only unique paths", async () => {
    const duplicateGroup: SourceRepoIdBackfillGroup = {
      orgId: "org-1",
      sourceRepo: "acme/old-name",
      rows: [
        { id: "duplicate-1", sourcePath: "skills/shared/SKILL.md" },
        { id: "unique", sourcePath: "skills/unique/SKILL.md" },
        { id: "duplicate-2", sourcePath: "skills/shared/SKILL.md" },
      ],
    };
    const calls: string[][] = [];

    const result = await backfillSourceRepoIdGroup(
      duplicateGroup,
      dependencies({
        stampRows: async (_candidate, _repositoryId, ids) => {
          calls.push([...ids]);
          return new Set(ids);
        },
      }),
    );

    expect(calls).toEqual([["unique"]]);
    expect(result.stampedRowIds).toEqual(["unique"]);
    expect(result.skippedRowIds).toEqual(["duplicate-1", "duplicate-2"]);
  });

  test("reports another failure and continues", async () => {
    const result = await backfillSourceRepoIdGroup(
      group,
      dependencies({
        repositoryIdByName: async () => {
          throw new Error("GitHub unavailable");
        },
      }),
    );

    expect(result).toMatchObject({
      status: "failed",
      error: "GitHub unavailable",
      stop: false,
    });
  });
});
