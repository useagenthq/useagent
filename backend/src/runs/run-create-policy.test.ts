import { describe, expect, test } from "bun:test";
import { runAttachmentIds, runRepoSelection, runSkillSelection } from "./run-create-policy";

describe("runAttachmentIds", () => {
  test("accepts v7 and uppercase v4 upload ids", () => {
    const ids = [
      "019fcfd6-1806-7de1-8564-de69fd55bffb",
      "550E8400-E29B-41D4-A716-446655440000",
    ];

    expect(runAttachmentIds(ids, true)).toEqual({ ok: true, ids });
  });

  test("preserves the invalid upload id response", () => {
    expect(runAttachmentIds(["not-a-uuid"], true)).toEqual({
      ok: false,
      error: "attachments contain an invalid upload id",
      status: 400,
    });
  });
});

describe("runRepoSelection", () => {
  test("rejects malformed repos and repo values", () => {
    expect(runRepoSelection({ repos: "acme/web" })).toEqual({
      ok: false,
      error: "repos must be an array of repository names",
    });
    expect(runRepoSelection({ repos: ["acme/web", 3] })).toEqual({
      ok: false,
      error: "repos must be an array of repository names",
    });
    expect(runRepoSelection({ repo: 3 })).toEqual({
      ok: false,
      error: "repo must be a repository name",
    });
  });

  test("rejects malformed branches containers", () => {
    for (const branches of [[], "main"]) {
      expect(runRepoSelection({ branches })).toEqual({
        ok: false,
        error: "branches must be an object mapping a repository name to a branch name",
      });
    }
  });

  test("rejects non-string branch values and names their keys", () => {
    expect(runRepoSelection({ branches: { "acme/web": 3 } })).toEqual({
      ok: false,
      error: 'branches["acme/web"] must be a branch name',
    });
    expect(runRepoSelection({ branches: { "acme/api": false } })).toEqual({
      ok: false,
      error: 'branches["acme/api"] must be a branch name',
    });
  });

  test("treats a null branch as the default branch", () => {
    expect(runRepoSelection({ repos: ["acme/web"], branches: { "acme/web": null } })).toEqual({
      ok: true,
      repos: ["acme/web"],
    });
  });

  test("formats branches, trims and deduplicates repos, and skips blanks", () => {
    expect(
      runRepoSelection({
        repos: [" acme/web ", "acme/api", "acme/web", "  "],
        branches: { "acme/web": " feature/auth ", "acme/api": "main" },
      }),
    ).toEqual({ ok: true, repos: ["acme/web:feature/auth", "acme/api:main"] });
  });

  test("supports repo back-compat and lets repos win", () => {
    expect(runRepoSelection({ repo: " acme/web " })).toEqual({ ok: true, repos: ["acme/web"] });
    expect(runRepoSelection({ repo: 3, repos: ["acme/api"] })).toEqual({ ok: true, repos: ["acme/api"] });
  });

  test("treats null repos and branches as absent", () => {
    expect(runRepoSelection({ repos: null, repo: "acme/web" })).toEqual({ ok: true, repos: ["acme/web"] });
    expect(runRepoSelection({ repos: ["acme/web"], branches: null })).toEqual({ ok: true, repos: ["acme/web"] });
  });

  test("returns an empty selection when repo fields are absent", () => {
    expect(runRepoSelection({})).toEqual({ ok: true, repos: [] });
  });
});

describe("runSkillSelection", () => {
  test("returns null for an absent or null skill", () => {
    expect(runSkillSelection(undefined)).toEqual({ ok: true, skill: null });
    expect(runSkillSelection(null)).toEqual({ ok: true, skill: null });
  });

  test("rejects a skill that is not an object", () => {
    for (const skill of ["skill-id", ["skill-id"], 3]) {
      expect(runSkillSelection(skill)).toEqual({
        ok: false,
        error: "skill must be an object with a skill id",
      });
    }
  });

  test("rejects a missing or blank id", () => {
    for (const skill of [{}, { id: "  " }, { id: 3 }]) {
      expect(runSkillSelection(skill)).toEqual({
        ok: false,
        error: "skill.id must be a skill id string",
      });
    }
  });

  test("rejects malformed versions", () => {
    for (const version of ["3", 0, -1, 1.5]) {
      expect(runSkillSelection({ id: "skill-id", version })).toEqual({
        ok: false,
        error: "skill.version must be a positive whole number",
      });
    }
  });

  test("normalizes valid skill selections", () => {
    expect(runSkillSelection({ id: "skill-id" })).toEqual({
      ok: true,
      skill: { id: "skill-id", version: null },
    });
    expect(runSkillSelection({ id: "skill-id", version: null })).toEqual({
      ok: true,
      skill: { id: "skill-id", version: null },
    });
    expect(runSkillSelection({ id: " skill-id ", version: 3 })).toEqual({
      ok: true,
      skill: { id: "skill-id", version: 3 },
    });
  });
});
