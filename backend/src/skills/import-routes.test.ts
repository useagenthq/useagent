import { describe, expect, test } from "bun:test";
import { GithubNotConnectedError, type GithubRepositoryAccess } from "../github/auth";
import { DiscoveryError } from "../github/discovery";
import { resolveUnlistedImportAccess } from "./import-routes";

describe("resolveUnlistedImportAccess", () => {
  test("checks the org connection first and uses anonymous public reads", async () => {
    const calls: string[] = [];
    const orgAccess: GithubRepositoryAccess = {
      orgId: "org-1",
      token: "ghp_org_secret",
      owner: "acme",
      source: "pat",
      connectionId: null,
    };

    const result = await resolveUnlistedImportAccess(
      "pub/skills",
      "org-1",
      async (orgId) => {
        calls.push(`resolve:${orgId}`);
        return orgAccess;
      },
      async (repo, access) => {
        calls.push(`public:${repo}:${String(access.token)}`);
        expect(access.token).toBeNull();
        return "Pub/Skills";
      },
    );

    expect(calls).toEqual(["resolve:org-1", "public:pub/skills:null"]);
    expect(result?.repo).toBe("Pub/Skills");
    expect(result?.access.token).toBeNull();
    expect(orgAccess.token).toBe("ghp_org_secret");
  });

  test("returns forbidden for a GitHub connection error", async () => {
    const result = await resolveUnlistedImportAccess(
      "pub/skills",
      "org-1",
      async () => {
        throw new GithubNotConnectedError("GitHub is not connected for this organization");
      },
      async () => {
        throw new Error("visibility lookup must not run");
      },
    );

    expect(result).toBeNull();
  });

  test("classifies another credential failure as upstream", async () => {
    let caught: unknown;
    try {
      await resolveUnlistedImportAccess(
        "pub/skills",
        "org-1",
        async (): Promise<GithubRepositoryAccess> => {
          throw new Error("installation token mint failed");
        },
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(DiscoveryError);
    expect((caught as DiscoveryError).kind).toBe("upstream");
    expect((caught as DiscoveryError).message).toBe(
      "GitHub credentials could not be resolved: installation token mint failed",
    );
  });
});
