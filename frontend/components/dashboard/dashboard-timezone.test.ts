import { beforeEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

import {
  dashboardSummaryPath,
  dashboardTimezone,
  loadDashboardSummary,
  syncDashboardTimezoneCookie,
} from "./dashboard-timezone";

if (typeof window === "undefined") GlobalRegistrator.register({ url: "http://localhost:3000/" });

let refreshes = 0;
let writtenCookie = "";

beforeEach(() => {
  // biome-ignore lint/suspicious/noDocumentCookie: This test exercises the real browser cookie boundary.
  document.cookie = "useagent-tz=; Path=/; Max-Age=0";
  refreshes = 0;
  writtenCookie = "";
});

function sync(timeZone: string) {
  return syncDashboardTimezoneCookie(
    document.cookie,
    timeZone,
    (value) => {
      writtenCookie = value;
      // biome-ignore lint/suspicious/noDocumentCookie: This test exercises the real browser cookie boundary.
      document.cookie = value;
    },
    () => document.cookie,
    () => {
      refreshes += 1;
    },
  );
}

describe("dashboard timezone cookie", () => {
  test("writes the browser zone and refreshes once when the cookie is missing", () => {
    expect(sync("America/Los_Angeles")).toBe(true);
    expect(writtenCookie).toBe(
      "useagent-tz=America/Los_Angeles; Path=/; SameSite=Lax; Max-Age=31536000",
    );
    expect(document.cookie).toContain("useagent-tz=America/Los_Angeles");
    expect(refreshes).toBe(1);
  });

  test("keeps an equal zone without refreshing", () => {
    // biome-ignore lint/suspicious/noDocumentCookie: This test exercises the real browser cookie boundary.
    document.cookie = "useagent-tz=Pacific/Kiritimati; Path=/";

    expect(sync("Pacific/Kiritimati")).toBe(false);
    expect(writtenCookie).toBe("");
    expect(refreshes).toBe(0);
  });

  test("does nothing for a falsy browser zone", () => {
    expect(sync("")).toBe(false);
    expect(writtenCookie).toBe("");
    expect(refreshes).toBe(0);
  });

  test("does not refresh when the cookie write is dropped", () => {
    const changed = syncDashboardTimezoneCookie(
      "useagent-tz=UTC",
      "Asia/Kolkata",
      (value) => {
        writtenCookie = value;
      },
      () => "useagent-tz=UTC",
      () => {
        refreshes += 1;
      },
    );

    expect(changed).toBe(false);
    expect(writtenCookie).toBe(
      "useagent-tz=Asia/Kolkata; Path=/; SameSite=Lax; Max-Age=31536000",
    );
    expect(refreshes).toBe(0);
  });

  test("uses UTC without a cookie and encodes a supplied zone in the summary path", () => {
    expect(dashboardTimezone(undefined)).toBe("UTC");
    expect(dashboardTimezone("")).toBe("UTC");
    expect(dashboardTimezone("Asia/Calcutta")).toBe("Asia/Calcutta");
    expect(dashboardSummaryPath(undefined)).toBe("/api/dashboard/summary?tz=UTC");
    expect(dashboardSummaryPath("America/Los_Angeles")).toBe(
      "/api/dashboard/summary?tz=America%2FLos_Angeles",
    );
  });
});

const summaryResponse = {
  stats: { total: 1, running: 0, queued: 0, completed: 1, failed: 0, completed_today: 1 },
  counts: { skills: 2, knowledge: 3 },
  daily: [],
  weekly: [],
  settlement_history_from: null,
  timezone: "UTC",
};

describe("dashboard summary loading", () => {
  test("returns null after the zoned and UTC reads both fail", async () => {
    const paths: string[] = [];
    const result = await loadDashboardSummary(async (path) => {
      paths.push(path);
      return null;
    }, "America/Los_Angeles");

    expect(result).toBeNull();
    expect(paths).toEqual([
      "/api/dashboard/summary?tz=America%2FLos_Angeles",
      "/api/dashboard/summary",
    ]);
  });

  test("returns the UTC read when the zoned read fails", async () => {
    const paths: string[] = [];
    const result = await loadDashboardSummary(async (path) => {
      paths.push(path);
      return path === "/api/dashboard/summary" ? summaryResponse : null;
    }, "CET");

    expect(result?.timezone).toBe("UTC");
    expect(paths).toEqual(["/api/dashboard/summary?tz=CET", "/api/dashboard/summary"]);
  });

  test("returns the zoned read without a second request", async () => {
    const paths: string[] = [];
    const result = await loadDashboardSummary(async (path) => {
      paths.push(path);
      return { ...summaryResponse, timezone: "America/Los_Angeles" };
    }, "America/Los_Angeles");

    expect(result?.timezone).toBe("America/Los_Angeles");
    expect(paths).toEqual(["/api/dashboard/summary?tz=America%2FLos_Angeles"]);
  });
});
