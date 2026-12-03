import { describe, expect, test } from "bun:test";
import type { backendFetch } from "./backend-fetch";
import { createRepoListRequest } from "./repo-list";

const shared = { isShared: () => true };
const listing = {
  configured: true,
  repos: [
    { full_name: "acme/api", name: "api", private: true, default_branch: "main" },
    { name: "no-full-name" },
  ],
};

function fetcher(responses: Array<{ status: number; body?: unknown }>): { fetch: typeof backendFetch; calls: number } {
  const state = { calls: 0, fetch: (async () => {
    const next = responses[Math.min(state.calls, responses.length - 1)] ?? { status: 500 };
    state.calls += 1;
    return new Response(next.body === undefined ? null : JSON.stringify(next.body), { status: next.status });
  }) as typeof backendFetch };
  return state;
}

describe("the repository list is one request per page", () => {
  test("concurrent consumers share one request and later consumers reuse its answer", async () => {
    const f = fetcher([{ status: 200, body: listing }]);
    const request = createRepoListRequest(f.fetch, shared);
    const [a, b] = await Promise.all([request.get(), request.get()]);
    expect(f.calls).toBe(1);
    expect(a).toEqual({
      configured: true,
      repos: [{ full_name: "acme/api", name: "api", private: true, default_branch: "main" }],
    });
    expect(b).toBe(a);
    expect(await request.get()).toBe(a);
    expect(f.calls).toBe(1);
  });

  test("a failed request is not kept: the next consumer asks again", async () => {
    const f = fetcher([{ status: 503 }, { status: 200, body: listing }]);
    const request = createRepoListRequest(f.fetch, shared);
    await expect(request.get()).rejects.toThrow("repos failed: 503");
    expect((await request.get()).repos).toHaveLength(1);
    expect(f.calls).toBe(2);
  });

  test("carries configured false with an empty repository list", async () => {
    const f = fetcher([{ status: 200, body: { configured: false, repos: [] } }]);
    const request = createRepoListRequest(f.fetch, shared);
    expect(await request.get()).toEqual({ configured: false, repos: [] });
    expect(await request.get()).toEqual({ configured: false, repos: [] });
    expect(f.calls).toBe(1);
  });

  test("carries configured true with the decoded repository list", async () => {
    const f = fetcher([{ status: 200, body: listing }]);
    const request = createRepoListRequest(f.fetch, shared);
    expect(await request.get()).toEqual({
      configured: true,
      repos: [{ full_name: "acme/api", name: "api", private: true, default_branch: "main" }],
    });
  });

  test("treats a missing configured field as not configured", async () => {
    const f = fetcher([{ status: 200, body: { repos: [] } }]);
    const request = createRepoListRequest(f.fetch, shared);
    expect(await request.get()).toEqual({ configured: false, repos: [] });
  });

  test("treats a non-boolean configured field as not configured", async () => {
    const f = fetcher([{ status: 200, body: { configured: "yes", repos: [] } }]);
    const request = createRepoListRequest(f.fetch, shared);
    expect(await request.get()).toEqual({ configured: false, repos: [] });
  });
});
