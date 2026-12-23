import { describe, expect, test } from "bun:test";
import { SandboxCredentialError } from "@useagent/sandbox-contract";
import { validateFlooConnection } from "./validate";

function fakeFetch(routes: Record<string, number>) {
  const calls: string[] = [];
  const fetchImpl = async (url: string, init: RequestInit): Promise<Response> => {
    const path = new URL(url).pathname;
    calls.push(`${init.method ?? "GET"} ${path}`);
    return new Response("{}", { status: routes[path] ?? 404 });
  };
  return { fetchImpl, calls };
}

describe("Floo credential validation", () => {
  test("a key without a snapshot performs one read-only account request", async () => {
    const api = fakeFetch({ "/v1/me": 200 });
    await validateFlooConnection({ apiKey: "floo_key" }, { fetchImpl: api.fetchImpl });
    expect(api.calls).toEqual(["GET /v1/me"]);
  });

  test("a snapshot image id must be visible to the account", async () => {
    const api = fakeFetch({ "/v1/me": 200, "/v1/images/image_123": 200 });
    await validateFlooConnection(
      { apiKey: "floo_key", snapshotName: " image_123 " },
      { fetchImpl: api.fetchImpl },
    );
    expect(api.calls).toEqual(["GET /v1/me", "GET /v1/images/image_123"]);

    const missing = fakeFetch({ "/v1/me": 200, "/v1/images/missing": 404 });
    await expect(validateFlooConnection(
      { apiKey: "floo_key", snapshotName: "missing" },
      { fetchImpl: missing.fetchImpl },
    )).rejects.toMatchObject({
      name: "SandboxCredentialError",
      code: "snapshot_not_found",
      httpStatus: 404,
    });
  });

  test("provider failures are classified by status and never message text", async () => {
    for (const [status, code, httpStatus] of [
      [401, "authentication_failed", 401],
      [403, "forbidden", 403],
      [429, "rate_limited", 429],
      [500, "provider_unavailable", 503],
    ] as const) {
      const api = fakeFetch({ "/v1/me": status });
      const error = await validateFlooConnection(
        { apiKey: "floo_key" },
        { fetchImpl: api.fetchImpl },
      ).catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(SandboxCredentialError);
      expect(error).toMatchObject({ code, httpStatus });
    }
  });

  test("transport failures become provider unavailable", async () => {
    const error = await validateFlooConnection(
      { apiKey: "floo_key" },
      { fetchImpl: async () => { throw new Error("socket closed"); } },
    ).catch((cause: unknown) => cause);
    expect(error).toMatchObject({
      name: "SandboxCredentialError",
      code: "provider_unavailable",
      httpStatus: 503,
    });
  });
});
