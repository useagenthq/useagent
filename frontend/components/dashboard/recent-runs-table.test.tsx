import { expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  AppRouterContext,
  type AppRouterInstance,
} from "next/dist/shared/lib/app-router-context.shared-runtime";

if (typeof window === "undefined") GlobalRegistrator.register({ url: "http://localhost:3000/" });

const { renderToStaticMarkup } = await import("react-dom/server");
const { RecentRunsTable } = await import("./recent-runs-table");

const router = {
  push() {},
  replace() {},
  refresh() {},
  back() {},
  forward() {},
  prefetch() {},
} as unknown as AppRouterInstance;

function renderRecentRuns(runs: React.ComponentProps<typeof RecentRunsTable>["runs"]) {
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(
    <AppRouterContext.Provider value={router}>
      <RecentRunsTable runs={runs} />
    </AppRouterContext.Provider>,
  );
  return host;
}

test("an empty recent-runs card explains the next step and links to a new thread", () => {
  const card = renderRecentRuns([]);

  expect(card.textContent).toContain("Start your first thread to see its runs here.");
  const link = card.querySelector('a[href="/agent/new"]');
  expect(link?.textContent?.trim()).toBe("New thread");
  // Screen readers read in document order: the line comes before the button.
  const line = [...card.querySelectorAll("p")].find(
    (p) => p.textContent?.trim() === "Start your first thread to see its runs here.",
  );
  expect(line).toBeDefined();
  expect(line!.compareDocumentPosition(link!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(card.querySelector('table[aria-label="Recent runs"]')).toBeNull();
});

test("a recent-runs card with data renders the table without the empty state", () => {
  const card = renderRecentRuns([
    {
      id: "run-1",
      prompt: "Check the release notes",
      model: "test-model",
      engine: "test-engine",
      repo: "acme/web",
      status: "completed",
      duration_ms: 4_000,
      created_at: "2026-12-03T12:00:00.000Z",
    },
  ]);

  expect(card.querySelector('table[aria-label="Recent runs"]')).not.toBeNull();
  expect(card.textContent).not.toContain("Start your first thread to see its runs here.");
  expect(card.querySelector('a[href="/agent/new"]')).toBeNull();
});
