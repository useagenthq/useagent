import { afterEach, describe, expect, spyOn, test } from "bun:test";

import * as backend from "@/lib/backend-fetch";
import { fetchRuns, fetchSidebarRuns, mergeRunPages, type Run } from "./runs-data";

function summary(id: string, status = "running") {
  return {
    id,
    prompt: "hello",
    model: "openai/gpt-5.6-luna",
    engine: "opencode",
    status,
    summary: null,
    duration_ms: null,
    project_id: null,
    repo: null,
    repos: [],
    repo_specs: [],
    connector: null,
    created_at: "2026-08-24T00:00:00.000Z",
    updated_at: "2026-08-24T00:00:00.000Z",
    latest_run_id: id,
    latest_status: status,
    latest_created_at: "2026-08-24T00:00:00.000Z",
    latest_updated_at: "2026-08-24T00:00:00.000Z",
  };
}

async function waitForCalls(spy: { mock: { calls: unknown[] } }, count: number): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (spy.mock.calls.length === count) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  expect(spy.mock.calls).toHaveLength(count);
}

afterEach(() => {
  (backend.backendFetch as { mockRestore?: () => void }).mockRestore?.();
});

describe("fetchSidebarRuns", () => {
  test("shares one compact backend request across concurrent sidebar consumers", async () => {
    const summaries = [summary("run-1")];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const request = spyOn(backend, "backendFetch").mockImplementation(async () => {
      await gate;
      return new Response(JSON.stringify({ runs: summaries }), { status: 200 });
    });

    const projects = fetchSidebarRuns();
    const threads = fetchSidebarRuns();
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(
      "/api/runs?view=summary&limit=100&include_active=1&include_native_children=1",
      { cache: "no-store" },
    );

    release();
    expect(await projects).toEqual(summaries);
    expect(await threads).toEqual(summaries);
  });

  test("queues one shared follow-up when invalidated during an in-flight request", async () => {
    const releases: Array<() => void> = [];
    const request = spyOn(backend, "backendFetch").mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          const call = releases.length + 1;
          releases.push(() =>
            resolve(new Response(JSON.stringify({ runs: [summary(`run-${call}`)] }))),
          );
        }),
    );

    const initial = fetchSidebarRuns();
    const initialPeer = fetchSidebarRuns();
    const refreshed = fetchSidebarRuns({ revalidate: true });
    const refreshedPeer = fetchSidebarRuns({ revalidate: true });
    expect(request).toHaveBeenCalledTimes(1);

    releases[0]!();
    await waitForCalls(request, 2);
    expect(request).toHaveBeenCalledTimes(2);

    releases[1]!();
    expect(await initial).toEqual([summary("run-2")]);
    expect(await initialPeer).toEqual([summary("run-2")]);
    expect(await refreshed).toEqual([summary("run-2")]);
    expect(await refreshedPeer).toEqual([summary("run-2")]);
  });

  test("reissues again when another invalidation arrives during the follow-up", async () => {
    const releases: Array<() => void> = [];
    const request = spyOn(backend, "backendFetch").mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          const call = releases.length + 1;
          releases.push(() =>
            resolve(new Response(JSON.stringify({ runs: [summary(`run-${call}`)] }))),
          );
        }),
    );

    const result = fetchSidebarRuns();
    void fetchSidebarRuns({ revalidate: true });
    releases[0]!();
    await waitForCalls(request, 2);
    expect(request).toHaveBeenCalledTimes(2);

    void fetchSidebarRuns({ revalidate: true });
    releases[1]!();
    await waitForCalls(request, 3);
    expect(request).toHaveBeenCalledTimes(3);

    releases[2]!();
    expect(await result).toEqual([summary("run-3")]);
  });

  test("drops malformed run statuses instead of normalizing them", async () => {
    spyOn(backend, "backendFetch").mockResolvedValue(
      new Response(JSON.stringify({ runs: [summary("run-1", "done"), summary("run-2")] })),
    );

    expect(await fetchSidebarRuns()).toEqual([summary("run-2")]);
  });

  test("keeps a thread on an engine this client does not know", async () => {
    const newer = { ...summary("run-1"), engine: "engine-from-a-newer-backend" };
    spyOn(backend, "backendFetch").mockResolvedValue(new Response(JSON.stringify({ runs: [newer] })));

    expect(await fetchSidebarRuns()).toEqual([newer]);
  });

  test("keeps legacy summary rows that omit the latest projection", async () => {
    const {
      latest_run_id: _latestRunId,
      latest_status: _latestStatus,
      latest_created_at: _latestCreatedAt,
      latest_updated_at: _latestUpdatedAt,
      ...legacySummary
    } = summary("legacy-run", "completed");
    spyOn(backend, "backendFetch").mockResolvedValue(
      new Response(JSON.stringify({ runs: [legacySummary] })),
    );

    expect(await fetchSidebarRuns()).toEqual([
      {
        ...legacySummary,
        latest_run_id: "legacy-run",
        latest_status: "completed",
        latest_created_at: legacySummary.created_at,
        latest_updated_at: legacySummary.updated_at,
      },
    ]);
  });
});

describe("fetchRuns", () => {
  test("asks for the newest page, then the page after a cursor, with the same filters", async () => {
    const request = spyOn(backend, "backendFetch").mockImplementation(async () =>
      new Response(JSON.stringify({ runs: [summary("run-1")], has_more: true, next_cursor: "eyJ2IjoxfQ" })),
    );

    expect(await fetchRuns()).toEqual({ runs: [summary("run-1")], nextCursor: "eyJ2IjoxfQ" });
    await fetchRuns({ cursor: "a+b/c=" });

    expect(request.mock.calls.map(([path]) => path)).toEqual([
      "/api/runs?view=summary&limit=100&include_active=1",
      "/api/runs?view=summary&limit=100&include_active=1&cursor=a%2Bb%2Fc%3D",
    ]);
  });

  test("reads a missing or malformed next_cursor as the last page", async () => {
    const request = spyOn(backend, "backendFetch");
    for (const body of [
      { runs: [summary("run-1")] },
      { runs: [summary("run-1")], has_more: false, next_cursor: null },
      { runs: [summary("run-1")], next_cursor: 42 },
      { runs: [summary("run-1")], next_cursor: "" },
    ]) {
      request.mockResolvedValueOnce(new Response(JSON.stringify(body)));
      expect((await fetchRuns()).nextCursor).toBeNull();
    }
  });

  test("throws on a failed page so the caller can offer a retry", async () => {
    spyOn(backend, "backendFetch").mockResolvedValue(new Response("{}", { status: 503 }));
    await expect(fetchRuns({ cursor: "next" })).rejects.toThrow("runs request failed: 503");
  });
});

describe("mergeRunPages", () => {
  test("appends older threads after the newest page and keeps the newest copy of a moved thread", () => {
    const moved = { ...summary("moved", "running") } as Run;
    const stale = { ...summary("moved", "completed") } as Run;
    const newest = [summary("run-1"), moved] as Run[];
    const older = [summary("run-2"), stale, summary("run-3"), summary("run-2")] as Run[];

    expect(mergeRunPages(newest, older).map((run) => [run.id, run.status])).toEqual([
      ["run-1", "running"],
      ["moved", "running"],
      ["run-2", "running"],
      ["run-3", "running"],
    ]);
  });
});
