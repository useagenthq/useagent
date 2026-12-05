import { describe, expect, test } from "bun:test";
import { getKnownRepo, repoNumericId, type RepoInfo } from "./repos";

const listed: RepoInfo = {
  external_id: "101",
  full_name: "acme/tools",
  name: "tools",
  private: true,
  default_branch: "main",
};

describe("listed repository identity", () => {
  test("returns the exactly named RepoInfo including its stable external id", async () => {
    const result = await getKnownRepo("acme/tools", "org-1", async (orgId) => {
      expect(orgId).toBe("org-1");
      return { configured: true, repos: [listed] };
    });

    expect(result).toEqual({
      external_id: "101",
      full_name: "acme/tools",
      name: "tools",
      private: true,
      default_branch: "main",
    });
    expect(repoNumericId(result!)).toBe(101);
  });

  test("returns null when only the capitalization differs", async () => {
    const missing = await getKnownRepo("ACME/TOOLS", "org-1", async () => ({
      configured: true,
      repos: [listed],
    }));

    expect(missing).toBeNull();
  });

  test("returns null for an unlisted repository or a listing without a numeric id", async () => {
    const missing = await getKnownRepo("acme/missing", "org-1", async () => ({
      configured: true,
      repos: [listed],
    }));
    expect(missing).toBeNull();
    expect(repoNumericId({})).toBeNull();
  });
});
