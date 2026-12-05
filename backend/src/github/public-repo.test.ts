import { afterEach, describe, expect, test } from "bun:test";
import type { GithubRepositoryAccess } from "./auth";
import { DiscoveryError, publicRepoInfo } from "./discovery";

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

describe("publicRepoInfo", () => {
  test("accepts a public repository without authorization", async () => {
    const authorizations: Array<string | null> = [];
    globalThis.fetch = (async (
      _input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ) => {
      authorizations.push(new Headers(init?.headers).get("authorization"));
      return Response.json({
        id: 101,
        full_name: "Pub/Skills",
        private: false,
        visibility: "public",
        size: 12,
      });
    }) as unknown as typeof fetch;

    expect(await publicRepoInfo("pub/skills", access)).toEqual({
      id: 101,
      fullName: "Pub/Skills",
      sizeKb: 12,
    });
    expect(authorizations).toEqual([null]);
  });

  test("rejects a repository when visibility is absent", async () => {
    globalThis.fetch = (async () =>
      Response.json({ id: 101, full_name: "pub/skills", private: false })) as unknown as typeof fetch;
    expect(await publicRepoInfo("pub/skills", access)).toBeNull();
  });

  test("rejects a private repository", async () => {
    globalThis.fetch = (async () =>
      Response.json({ id: 102, full_name: "acme/hidden", private: true })) as unknown as typeof fetch;
    expect(await publicRepoInfo("acme/hidden", access)).toBeNull();
  });

  test("rejects a private repository without requiring an id", async () => {
    globalThis.fetch = (async () =>
      Response.json({
        full_name: "acme/hidden",
        private: true,
        visibility: "private",
      })) as unknown as typeof fetch;
    expect(await publicRepoInfo("acme/hidden", access)).toBeNull();
  });

  test("rejects an internal repository", async () => {
    globalThis.fetch = (async () =>
      Response.json({
        id: 103,
        full_name: "acme/internal",
        private: false,
        visibility: "internal",
      })) as unknown as typeof fetch;
    expect(await publicRepoInfo("acme/internal", access)).toBeNull();
  });

  test("returns null for a missing repository", async () => {
    globalThis.fetch = (async () =>
      new Response("not found", { status: 404 })) as unknown as typeof fetch;
    expect(await publicRepoInfo("pub/missing", access)).toBeNull();
  });

  test("throws upstream for an unexpected successful status", async () => {
    globalThis.fetch = (async () => new Response(null, { status: 204 })) as unknown as typeof fetch;
    await expect(publicRepoInfo("pub/empty", access)).rejects.toMatchObject({
      kind: "upstream",
    });
  });

  test("throws upstream for a malformed successful response", async () => {
    globalThis.fetch = (async () =>
      new Response("{", {
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;
    await expect(publicRepoInfo("pub/malformed", access)).rejects.toMatchObject({
      kind: "upstream",
    });
  });

  test("throws upstream for a non-object successful response", async () => {
    globalThis.fetch = (async () => Response.json(null)) as unknown as typeof fetch;
    await expect(publicRepoInfo("pub/no-object", access)).rejects.toMatchObject({
      kind: "upstream",
    });
  });

  test("throws upstream when a successful response has no canonical full name", async () => {
    globalThis.fetch = (async () =>
      Response.json({ id: 104, private: false, visibility: "public" })) as unknown as typeof fetch;
    await expect(publicRepoInfo("pub/no-name", access)).rejects.toMatchObject({
      kind: "upstream",
    });
  });

  test("throws upstream when the canonical full name is invalid", async () => {
    globalThis.fetch = (async () =>
      Response.json({
        id: 105,
        full_name: "not-a-repo",
        private: false,
        visibility: "public",
      })) as unknown as typeof fetch;
    await expect(publicRepoInfo("pub/bad-name", access)).rejects.toMatchObject({
      kind: "upstream",
    });
  });

  test("throws upstream when a successful response has no repository id", async () => {
    globalThis.fetch = (async () =>
      Response.json({
        full_name: "pub/no-id",
        private: false,
        visibility: "public",
        size: 12,
      })) as unknown as typeof fetch;
    await expect(publicRepoInfo("pub/no-id", access)).rejects.toMatchObject({
      kind: "upstream",
      message: "GitHub repository visibility read returned an unreadable response for pub/no-id",
    });
  });

  test("throws upstream when a successful response has a non-integer repository id", async () => {
    globalThis.fetch = (async () =>
      Response.json({
        id: 101.5,
        full_name: "pub/bad-id",
        private: false,
        visibility: "public",
        size: 12,
      })) as unknown as typeof fetch;
    await expect(publicRepoInfo("pub/bad-id", access)).rejects.toMatchObject({
      kind: "upstream",
      message: "GitHub repository visibility read returned an unreadable response for pub/bad-id",
    });
  });

  test("throws an upstream DiscoveryError for a GitHub failure", async () => {
    globalThis.fetch = (async () =>
      new Response("failed", { status: 500 })) as unknown as typeof fetch;
    try {
      await publicRepoInfo("pub/failing", access);
      throw new Error("expected publicRepoInfo to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(DiscoveryError);
      expect((error as DiscoveryError).kind).toBe("upstream");
    }
  });

  test("classifies an exhausted 403 with its UTC reset time", async () => {
    let cancelled = false;
    globalThis.fetch = (async () =>
      new Response(new ReadableStream({
        cancel() {
          cancelled = true;
        },
      }), {
        status: 403,
        headers: {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": "1893456000",
        },
      })) as unknown as typeof fetch;
    await expect(publicRepoInfo("pub/limited", access)).rejects.toMatchObject({
      kind: "rate_limited",
      message:
        "GitHub's rate limit for this organization's GitHub connection was reached. Try again after 2030-01-01T00:00:00.000Z.",
    });
    expect(cancelled).toBe(true);
  });

  test("classifies a 403 with retry-after as rate limited", async () => {
    const originalNow = Date.now;
    Date.now = () => 1_893_455_940_000;
    globalThis.fetch = (async () =>
      new Response("limited", {
        status: 403,
        headers: { "retry-after": "60" },
      })) as unknown as typeof fetch;
    try {
      await expect(publicRepoInfo("pub/limited", access)).rejects.toMatchObject({
        kind: "rate_limited",
        message:
          "GitHub's rate limit for this organization's GitHub connection was reached. Try again after 2030-01-01T00:00:00.000Z.",
      });
    } finally {
      Date.now = originalNow;
    }
  });

  test("classifies any 429 as rate limited", async () => {
    let cancelled = false;
    globalThis.fetch = (async () =>
      new Response(new ReadableStream({
        cancel() {
          cancelled = true;
        },
      }), { status: 429 })) as unknown as typeof fetch;
    await expect(publicRepoInfo("pub/limited", access)).rejects.toMatchObject({
      kind: "rate_limited",
      message:
        "GitHub's rate limit for this organization's GitHub connection was reached. Try again after a few minutes.",
    });
    expect(cancelled).toBe(true);
  });

  test("keeps the rate-limit error when cancelling the response body fails", async () => {
    let cancelled = false;
    globalThis.fetch = (async () =>
      new Response(new ReadableStream({
        cancel() {
          cancelled = true;
          return Promise.reject(new Error("cancel failed"));
        },
      }), { status: 429 })) as unknown as typeof fetch;
    await expect(publicRepoInfo("pub/limited", access)).rejects.toMatchObject({
      kind: "rate_limited",
      message:
        "GitHub's rate limit for this organization's GitHub connection was reached. Try again after a few minutes.",
    });
    expect(cancelled).toBe(true);
  });

  test("does not wait for response body cancellation before reporting a rate limit", async () => {
    let cancelled = false;
    globalThis.fetch = (async () =>
      new Response(new ReadableStream({
        cancel() {
          cancelled = true;
          return new Promise<void>(() => {});
        },
      }), { status: 429 })) as unknown as typeof fetch;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        publicRepoInfo("pub/limited", access).then(
          () => ({ kind: "resolved" as const }),
          (error: unknown) => ({ kind: "rejected" as const, error }),
        ),
        new Promise<{ kind: "deadline" }>((resolve) => {
          deadline = setTimeout(() => resolve({ kind: "deadline" }), 50);
        }),
      ]);
      expect(result.kind).toBe("rejected");
      if (result.kind === "rejected") {
        expect(result.error).toMatchObject({
          kind: "rate_limited",
          message:
            "GitHub's rate limit for this organization's GitHub connection was reached. Try again after a few minutes.",
        });
      }
    } finally {
      if (deadline) clearTimeout(deadline);
    }
    expect(cancelled).toBe(true);
  });

  test("keeps a plain 403 as an upstream error", async () => {
    globalThis.fetch = (async () =>
      new Response("forbidden", { status: 403 })) as unknown as typeof fetch;
    await expect(publicRepoInfo("pub/forbidden", access)).rejects.toMatchObject({
      kind: "upstream",
      message: "GitHub repository visibility read failed for pub/forbidden: HTTP 403",
    });
  });

  test("a response body that stalls fails as upstream instead of hanging", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      // Never close the stalled response from this side; only the client may give up.
      idleTimeout: 0,
      fetch: () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"full_name":'));
            },
          }),
          { headers: { "content-type": "application/json" } },
        ),
    });
    globalThis.fetch = ((_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
      originalFetch(`http://127.0.0.1:${server.port}/`, init)) as typeof fetch;
    try {
      await expect(publicRepoInfo("pub/stalled", access)).rejects.toMatchObject({
        kind: "upstream",
      });
    } finally {
      await server.stop(true);
    }
  }, 20_000);

  test("rejects a malformed repository reference before fetching", async () => {
    let fetched = false;
    globalThis.fetch = (async () => {
      fetched = true;
      return Response.json({ full_name: "pub/skills", private: false });
    }) as unknown as typeof fetch;
    try {
      await publicRepoInfo("not-a-repo", access);
      throw new Error("expected publicRepoInfo to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(DiscoveryError);
      expect((error as DiscoveryError).kind).toBe("bad_request");
    }
    expect(fetched).toBe(false);
  });
});
