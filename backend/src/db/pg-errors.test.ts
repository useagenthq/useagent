import { describe, expect, test } from "bun:test";
import { isConnectionError, isUniqueViolationOf } from "./pg-errors";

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

describe("isConnectionError", () => {
  for (const code of [
    "57P01",
    "57P02",
    "57P03",
    "CONNECTION_CLOSED",
    "CONNECTION_ENDED",
    "CONNECTION_DESTROYED",
    "CONNECT_TIMEOUT",
    "ECONNREFUSED",
    "ECONNRESET",
    "ETIMEDOUT",
    "EPIPE",
    "ENOTFOUND",
    "EHOSTUNREACH",
    "ENETUNREACH",
    "EAI_AGAIN",
    "ENOENT",
  ]) {
    test(`recognizes ${code}`, () => {
      expect(isConnectionError(Object.assign(new Error("connect failed"), { code }))).toBe(true);
    });
  }

  test("recognizes class 08 SQLSTATEs", () => {
    expect(isConnectionError(Object.assign(new Error("connection failure"), { code: "08006" }))).toBe(true);
  });

  test("follows the error cause chain", () => {
    const error = new Error("query failed", {
      cause: Object.assign(new Error("socket failed"), { code: "ECONNREFUSED" }),
    });
    expect(isConnectionError(error)).toBe(true);
  });

  test("recognizes a connection error inside an AggregateError", () => {
    const error = new AggregateError([
      Object.assign(new Error("authentication failed"), { code: "28P01" }),
      Object.assign(new Error("IPv6 failed"), { code: "EHOSTUNREACH" }),
    ]);
    expect(isConnectionError(error)).toBe(true);
  });

  test("does not classify an AggregateError of non-connection errors", () => {
    const error = new AggregateError([
      Object.assign(new Error("authentication failed"), { code: "28P01" }),
      new Error("query failed"),
    ]);
    expect(isConnectionError(error)).toBe(false);
  });

  for (const code of ["28P01", "28000", "3D000", "40001"]) {
    test(`does not classify ${code} as a connection error`, () => {
      expect(isConnectionError(Object.assign(new Error("database error"), { code }))).toBe(false);
    });
  }

  test("does not classify an ordinary error as a connection error", () => {
    expect(isConnectionError(new Error("query failed"))).toBe(false);
  });
});
