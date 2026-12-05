import { afterEach, describe, expect, test } from "bun:test";
import type { GithubRepositoryAccess } from "./auth";
import { DiscoveryError, publicRepoFullName } from "./discovery";

const originalFetch = globalThis.fetch;
const access: GithubRepositoryAccess = {
  orgId: "org-test",
  token: null,
  owner: "acme",
  source: "pat",
  connectionId: null,
};

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("publicRepoFullName", () => {
  test("accepts a public repository without authorization", async () => {
    const authorizations: Array<string | null> = [];
    globalThis.fetch = (async (
      _input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ) => {
      authorizations.push(new Headers(init?.headers).get("authorization"));
      return Response.json({ full_name: "Pub/Skills", private: false, visibility: "public" });
    }) as unknown as typeof fetch;

    expect(await publicRepoFullName("pub/skills", access)).toBe("Pub/Skills");
    expect(authorizations).toEqual([null]);
  });

  test("rejects a repository when visibility is absent", async () => {
    globalThis.fetch = (async () =>
      Response.json({ full_name: "pub/skills", private: false })) as unknown as typeof fetch;
    expect(await publicRepoFullName("pub/skills", access)).toBeNull();
  });

  test("rejects a private repository", async () => {
    globalThis.fetch = (async () =>
      Response.json({ full_name: "acme/hidden", private: true })) as unknown as typeof fetch;
    expect(await publicRepoFullName("acme/hidden", access)).toBeNull();
  });

  test("rejects an internal repository", async () => {
    globalThis.fetch = (async () =>
      Response.json({
        full_name: "acme/internal",
        private: false,
        visibility: "internal",
      })) as unknown as typeof fetch;
    expect(await publicRepoFullName("acme/internal", access)).toBeNull();
  });

  test("returns null for a missing repository", async () => {
    globalThis.fetch = (async () =>
      new Response("not found", { status: 404 })) as unknown as typeof fetch;
    expect(await publicRepoFullName("pub/missing", access)).toBeNull();
  });

  test("throws upstream for an unexpected successful status", async () => {
    globalThis.fetch = (async () => new Response(null, { status: 204 })) as unknown as typeof fetch;
    await expect(publicRepoFullName("pub/empty", access)).rejects.toMatchObject({
      kind: "upstream",
    });
  });

  test("throws upstream for a malformed successful response", async () => {
    globalThis.fetch = (async () =>
      new Response("{", {
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;
    await expect(publicRepoFullName("pub/malformed", access)).rejects.toMatchObject({
      kind: "upstream",
    });
  });

  test("throws upstream for a non-object successful response", async () => {
    globalThis.fetch = (async () => Response.json(null)) as unknown as typeof fetch;
    await expect(publicRepoFullName("pub/no-object", access)).rejects.toMatchObject({
      kind: "upstream",
    });
  });

  test("throws upstream when a successful response has no canonical full name", async () => {
    globalThis.fetch = (async () =>
      Response.json({ private: false, visibility: "public" })) as unknown as typeof fetch;
    await expect(publicRepoFullName("pub/no-name", access)).rejects.toMatchObject({
      kind: "upstream",
    });
  });

  test("throws upstream when the canonical full name is invalid", async () => {
    globalThis.fetch = (async () =>
      Response.json({
        full_name: "not-a-repo",
        private: false,
        visibility: "public",
      })) as unknown as typeof fetch;
    await expect(publicRepoFullName("pub/bad-name", access)).rejects.toMatchObject({
      kind: "upstream",
    });
  });

  test("throws an upstream DiscoveryError for a GitHub failure", async () => {
    globalThis.fetch = (async () =>
      new Response("failed", { status: 500 })) as unknown as typeof fetch;
    try {
      await publicRepoFullName("pub/failing", access);
      throw new Error("expected publicRepoFullName to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(DiscoveryError);
      expect((error as DiscoveryError).kind).toBe("upstream");
    }
  });

  test("rejects a malformed repository reference before fetching", async () => {
    let fetched = false;
    globalThis.fetch = (async () => {
      fetched = true;
      return Response.json({ full_name: "pub/skills", private: false });
    }) as unknown as typeof fetch;
    try {
      await publicRepoFullName("not-a-repo", access);
      throw new Error("expected publicRepoFullName to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(DiscoveryError);
      expect((error as DiscoveryError).kind).toBe("bad_request");
    }
    expect(fetched).toBe(false);
  });
});
