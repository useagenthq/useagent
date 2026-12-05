import { afterEach, describe, expect, test } from "bun:test";
import type { GithubRepositoryAccess } from "./auth";
import { repositoryIdByName } from "./discovery";

const originalFetch = globalThis.fetch;
const access: GithubRepositoryAccess = {
  orgId: "org-test",
  token: "test-token",
  owner: "acme",
  source: "pat",
  connectionId: null,
};

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("repositoryIdByName", () => {
  test("returns the id from GitHub's final repository answer", async () => {
    globalThis.fetch = (async () => Response.json({ id: 101 })) as unknown as typeof fetch;
    expect(await repositoryIdByName("acme/old-name", access)).toBe(101);
  });

  test("throws upstream when a successful answer has no valid id", async () => {
    globalThis.fetch = (async () => Response.json({ id: "101" })) as unknown as typeof fetch;
    await expect(repositoryIdByName("acme/tools", access)).rejects.toMatchObject({
      kind: "upstream",
    });
  });

  test("returns null for 404", async () => {
    globalThis.fetch = (async () =>
      new Response("not found", { status: 404 })) as unknown as typeof fetch;
    expect(await repositoryIdByName("acme/missing", access)).toBeNull();
  });
});
