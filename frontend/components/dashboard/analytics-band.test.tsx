import { expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

if (typeof window === "undefined") GlobalRegistrator.register({ url: "http://localhost:3000/" });

const { renderToStaticMarkup } = await import("react-dom/server");
const { AnalyticsBand } = await import("./analytics-band");

function renderAnalytics(timezone: string, settlementHistoryFrom: string | null = null) {
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(
    <AnalyticsBand
      daily={[{ key: "2026-12-03", label: "Dec 3", total: 1, completed: 1, failed: 0 }]}
      combo={[{ key: "2026-12-01", label: "Dec 1", runs: 1 }]}
      settlementHistoryFrom={settlementHistoryFrom}
      timezone={timezone}
    />,
  );
  return host;
}

test("dashboard analytics captions name a non-UTC timezone", () => {
  const analytics = renderAnalytics("America/Los_Angeles", "2026-12-03T01:00:00.000Z");
  expect(Array.from(analytics.querySelectorAll("caption"), (caption) => caption.textContent ?? "")).toEqual([
    "Runs finished by day (America/Los_Angeles)",
    "Runs created by week (America/Los_Angeles)",
  ]);
  expect(analytics.textContent).toContain("Recorded since Dec 2");
});

test("dashboard analytics captions keep the existing UTC wording", () => {
  const analytics = renderAnalytics("UTC");
  expect(Array.from(analytics.querySelectorAll("caption"), (caption) => caption.textContent ?? "")).toEqual([
    "Runs finished by UTC day",
    "Runs created by UTC week",
  ]);
  expect(analytics.textContent).toContain("No exact settlement history yet");
});

test("dashboard settlement history falls back to UTC for an invalid zone", () => {
  const analytics = renderAnalytics("not-a-zone", "2026-12-03T01:00:00.000Z");
  expect(analytics.textContent).toContain("Recorded since Dec 3");
});
