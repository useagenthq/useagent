import { describe, expect, test } from "bun:test";
import {
  GithubIntegrationRevokedError,
  GithubNotConnectedError,
  isGithubConnectionForbiddenError,
} from "./auth";

describe("isGithubConnectionForbiddenError", () => {
  test("accepts a missing connection", () => {
    expect(isGithubConnectionForbiddenError(new GithubNotConnectedError())).toBe(true);
  });

  test("accepts legacy tenant access denial with its original message", () => {
    const error = new GithubNotConnectedError(
      "GitHub repository access is not available to this organization",
    );
    expect(error.message).toBe("GitHub repository access is not available to this organization");
    expect(isGithubConnectionForbiddenError(error)).toBe(true);
  });

  test("accepts a revoked integration", () => {
    expect(isGithubConnectionForbiddenError(new GithubIntegrationRevokedError())).toBe(true);
  });

  test("rejects another credential failure", () => {
    expect(isGithubConnectionForbiddenError(new Error("GitHub token mint failed"))).toBe(false);
  });
});
