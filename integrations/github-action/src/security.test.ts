import { describe, expect, test } from "bun:test";
import {
  parseBooleanFlag,
  parseBoundedInt,
  redactSensitiveText,
  validateEventRepository,
  validateRepositoryName,
  validateSameRepoPullRequest,
} from "./security";

describe("validateRepositoryName", () => {
  test("accepts owner/name and rejects malformed values", () => {
    expect(validateRepositoryName("useagenthq/useagent")).toBe("useagenthq/useagent");
    expect(() => validateRepositoryName("")).toThrow("GITHUB_REPOSITORY must be owner/name.");
    expect(() => validateRepositoryName("useagenthq")).toThrow("GITHUB_REPOSITORY must be owner/name.");
    expect(() => validateRepositoryName("a/b/c")).toThrow("GITHUB_REPOSITORY must be owner/name.");
  });
});

describe("parseBooleanFlag", () => {
  test("parses true, false, and empty values", () => {
    expect(parseBooleanFlag(undefined, "pr-review")).toBe(false);
    expect(parseBooleanFlag("", "pr-review")).toBe(false);
    expect(parseBooleanFlag("false", "pr-review")).toBe(false);
    expect(parseBooleanFlag("TRUE", "pr-review")).toBe(true);
    expect(() => parseBooleanFlag("yes", "pr-review")).toThrow('pr-review must be "true" or "false".');
  });
});

describe("parseBoundedInt", () => {
  test("enforces defaults and integer bounds", () => {
    expect(parseBoundedInt(undefined, "limit", { defaultValue: 10, min: 1, max: 50 })).toBe(10);
    expect(parseBoundedInt("5", "limit", { defaultValue: 10, min: 1, max: 50 })).toBe(5);
    expect(() => parseBoundedInt("0", "limit", { defaultValue: 10, min: 1, max: 50 })).toThrow();
    expect(() => parseBoundedInt("51", "limit", { defaultValue: 10, min: 1, max: 50 })).toThrow();
    expect(() => parseBoundedInt("2.5", "limit", { defaultValue: 10, min: 1, max: 50 })).toThrow();
  });
});

describe("validateEventRepository", () => {
  test("accepts matching repository regardless of case", () => {
    const result = validateEventRepository("UseAgentHQ/UseAgent", {
      repository: { full_name: "useagenthq/useagent", default_branch: "main" },
    });
    expect(result).toEqual({
      ok: true,
      fullName: "useagenthq/useagent",
      defaultBranch: "main",
    });
  });

  test("fails closed when repository metadata is missing or mismatched", () => {
    expect(validateEventRepository("useagenthq/useagent", null).ok).toBe(false);
    expect(validateEventRepository("useagenthq/useagent", {}).ok).toBe(false);
    expect(
      validateEventRepository("useagenthq/useagent", {
        repository: { full_name: "attacker/useagent" },
      }).ok,
    ).toBe(false);
  });
});

describe("validateSameRepoPullRequest", () => {
  const sameRepoPr = {
    number: 42,
    title: "Fix race condition",
    body: "Details",
    state: "open",
    head: {
      sha: "abcdef1234567890",
      ref: "fix/race",
      repo: { full_name: "useagenthq/useagent", fork: false },
    },
    base: {
      ref: "main",
      repo: { full_name: "useagenthq/useagent" },
    },
  };

  test("accepts valid same-repository pull request", () => {
    const result = validateSameRepoPullRequest("useagenthq/useagent", sameRepoPr, {
      defaultBranch: "main",
      requireOpen: true,
      disallowBaseBranchHead: true,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.pullRequest.number).toBe(42);
      expect(result.pullRequest.headRef).toBe("fix/race");
    }
  });

  test("rejects fork pull requests by full_name, fork flag, or missing head.repo", () => {
    const forkByRepo = validateSameRepoPullRequest("useagenthq/useagent", {
      ...sameRepoPr,
      head: { ...sameRepoPr.head, repo: { full_name: "external/useagent", fork: false } },
    });
    expect(forkByRepo.ok).toBe(false);
    if (!forkByRepo.ok) expect(forkByRepo.kind).toBe("fork");

    const forkByFlag = validateSameRepoPullRequest("useagenthq/useagent", {
      ...sameRepoPr,
      head: { ...sameRepoPr.head, repo: { full_name: "useagenthq/useagent", fork: true } },
    });
    expect(forkByFlag.ok).toBe(false);
    if (!forkByFlag.ok) expect(forkByFlag.kind).toBe("fork");

    const deletedFork = validateSameRepoPullRequest("useagenthq/useagent", {
      ...sameRepoPr,
      head: { ...sameRepoPr.head, repo: null },
    });
    expect(deletedFork.ok).toBe(false);
    if (!deletedFork.ok) expect(deletedFork.kind).toBe("fork");
  });

  test("rejects unauthorized base repo and protected default/base branch heads", () => {
    const wrongBase = validateSameRepoPullRequest("useagenthq/useagent", {
      ...sameRepoPr,
      base: { ref: "main", repo: { full_name: "other/repo" } },
    });
    expect(wrongBase.ok).toBe(false);
    if (!wrongBase.ok) expect(wrongBase.kind).toBe("unauthorized");

    const defaultBranchHead = validateSameRepoPullRequest(
      "useagenthq/useagent",
      {
        ...sameRepoPr,
        head: { ...sameRepoPr.head, ref: "main" },
        base: { ref: "release", repo: { full_name: "useagenthq/useagent" } },
      },
      { defaultBranch: "main", disallowBaseBranchHead: true },
    );
    expect(defaultBranchHead.ok).toBe(false);
    if (!defaultBranchHead.ok) expect(defaultBranchHead.kind).toBe("protected-branch");
  });
});

describe("redactSensitiveText", () => {
  test("redacts tokens, keys, headers, and explicit secrets", () => {
    const input = [
      "GITHUB_TOKEN=ghp_1234567890abcdef1234567890",
      "USEAGENT_API_KEY=uak_secret_value_123",
      "Authorization: Bearer super_secret_token",
      "MY_CUSTOM_SECRET=custom_secret_xyz",
      "exact=my_known_secret_value",
      "-----BEGIN RSA PRIVATE KEY-----\nabc123\n-----END RSA PRIVATE KEY-----",
    ].join("\n");

    const redacted = redactSensitiveText(input, ["my_known_secret_value"]);
    expect(redacted).not.toContain("ghp_1234567890abcdef1234567890");
    expect(redacted).not.toContain("uak_secret_value_123");
    expect(redacted).not.toContain("super_secret_token");
    expect(redacted).not.toContain("custom_secret_xyz");
    expect(redacted).not.toContain("my_known_secret_value");
    expect(redacted).not.toContain("abc123");
  });
});
