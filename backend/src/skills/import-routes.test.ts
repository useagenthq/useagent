import { describe, expect, test } from "bun:test";
import { GithubNotConnectedError, type GithubRepositoryAccess } from "../github/auth";
import { DiscoveryError, MAX_PUBLIC_SCAN_REPO_KB } from "../github/discovery";
import { resolveUnlistedImportAccess } from "./import-routes";

describe("resolveUnlistedImportAccess", () => {
  test("uses the org access for the public check and later reads", async () => {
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
        expect(access).toBe(orgAccess);
        return { id: 101, fullName: "Pub/Skills", sizeKb: 12 };
      },
    );

    expect(calls).toEqual(["resolve:org-1", "public:pub/skills:ghp_org_secret"]);
    expect(result?.repo).toBe("Pub/Skills");
    expect(result?.repoId).toBe(101);
    expect(result?.access).toBe(orgAccess);
    expect(orgAccess.token).toBe("ghp_org_secret");
  });

  test("refuses a private repository visible to the org token", async () => {
    const orgAccess: GithubRepositoryAccess = {
      orgId: "org-1",
      token: "ghp_org_secret",
      owner: "acme",
      source: "pat",
      connectionId: null,
    };
    let scanned = false;
    const result = await resolveUnlistedImportAccess(
      "acme/secret",
      "org-1",
      async () => orgAccess,
      async (_repo, access) => {
        expect(access).toBe(orgAccess);
        return null;
      },
    );
    if (result) scanned = true;

    expect(result).toBeNull();
    expect(scanned).toBe(false);
  });

  test("applies the public repository size cap only to scans", async () => {
    const access: GithubRepositoryAccess = {
      orgId: "org-1",
      token: "token",
      owner: "acme",
      source: "pat",
      connectionId: null,
    };
    const resolvePublicRepo = async () => ({ id: 102, fullName: "pub/huge", sizeKb: 2_000_000 });
    const imported = await resolveUnlistedImportAccess(
      "pub/huge",
      "org-1",
      async () => access,
      resolvePublicRepo,
    );
    expect(imported).toEqual({ access, repo: "pub/huge", repoId: 102 });

    await expect(
      resolveUnlistedImportAccess(
        "pub/huge",
        "org-1",
        async () => access,
        resolvePublicRepo,
        true,
      ),
    ).rejects.toMatchObject({
      kind: "too_large",
      message: "pub/huge is too large to scan (1954 MB; the limit is 1024 MB).",
    });
  });

  test("accepts a public repository exactly at the scan size cap", async () => {
    const access: GithubRepositoryAccess = {
      orgId: "org-1",
      token: "token",
      owner: "acme",
      source: "pat",
      connectionId: null,
    };
    const result = await resolveUnlistedImportAccess(
      "pub/limit",
      "org-1",
      async () => access,
      async () => ({ id: 103, fullName: "pub/limit", sizeKb: MAX_PUBLIC_SCAN_REPO_KB }),
      true,
    );
    expect(result).toEqual({ access, repo: "pub/limit", repoId: 103 });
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
