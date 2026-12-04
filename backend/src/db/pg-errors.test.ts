import { describe, expect, test } from "bun:test";
import { isUniqueViolationOf } from "./pg-errors";

describe("isUniqueViolationOf", () => {
  test("matches only the named unique constraint on the driver error", () => {
    const wrapped = {
      message: "Failed query",
      cause: { code: "23505", constraint_name: "uq_skills_org_name" },
    };

    expect(isUniqueViolationOf(wrapped, "uq_skills_org_name")).toBe(true);
    expect(isUniqueViolationOf(wrapped, "uq_skill_rev")).toBe(false);
  });

  test("requires the unique-violation SQLSTATE", () => {
    const wrapped = {
      message: "Failed query",
      cause: { code: "23503", constraint_name: "uq_skills_org_name" },
    };

    expect(isUniqueViolationOf(wrapped, "uq_skills_org_name")).toBe(false);
  });

  test("does not match an ordinary error", () => {
    expect(isUniqueViolationOf(new Error("boom"), "uq_skills_org_name")).toBe(false);
  });
});
