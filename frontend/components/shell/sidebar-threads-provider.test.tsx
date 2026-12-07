import { expect, test } from "bun:test";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { OrgChange } from "@/lib/org-changes";
import {
  refreshesSidebarThreads,
  SidebarThreadsProvider,
  useSidebarThreads,
  useSidebarThreadsLoading,
} from "./sidebar-threads-provider";
import { findThreadMatches } from "./thread-discovery";

function Probe(): ReactNode {
  return <span data-count={useSidebarThreads().length} data-loading={useSidebarThreadsLoading()} />;
}

test("the AppShell provider supplies one shared initial snapshot to consumers", () => {
  expect(
    renderToStaticMarkup(
      <SidebarThreadsProvider>
        <Probe />
      </SidebarThreadsProvider>,
    ),
  ).toContain('data-count="0"');
  expect(
    renderToStaticMarkup(
      <SidebarThreadsProvider>
        <Probe />
      </SidebarThreadsProvider>,
    ),
  ).toContain('data-loading="true"');
});

test("findThreadMatches matches a word from the second line of a multi-line message", () => {
  const run = {
    id: "thread-1",
    prompt: "Write a summary\nInclude the quarterly numbers",
    status: "completed" as const,
    latest_status: null,
    repo: null,
    repos: [],
    repo_specs: [],
    created_at: "2024-01-01T00:00:00Z",
    updated_at: "2024-01-01T00:00:00Z",
    latest_created_at: null,
    latest_updated_at: null,
  };
  const results = findThreadMatches([run], "quarterly");
  expect(results).toHaveLength(1);
  expect(results[0].id).toBe("thread-1");
});

test("findThreadMatches matches a word from one of the thread's repos", () => {
  const run = {
    id: "thread-2",
    prompt: "Fix the bug",
    status: "completed" as const,
    latest_status: null,
    repo: null,
    repos: ["acme-corp/frontend"],
    repo_specs: [{ repo: "acme-corp/backend" }],
    created_at: "2024-01-01T00:00:00Z",
    updated_at: "2024-01-01T00:00:00Z",
    latest_created_at: null,
    latest_updated_at: null,
  };
  const results = findThreadMatches([run], "backend");
  expect(results).toHaveLength(1);
  expect(results[0].id).toBe("thread-2");
});

test("run, relationship, execution, and fired-automation invalidations refresh the snapshot", () => {
  for (const action of ["created", "running", "settled", "cancelled"] as const) {
    const change: OrgChange = { type: "run", action, runId: "run-1", threadId: "thread-1" };
    expect(refreshesSidebarThreads(change)).toBe(true);
  }
  expect(refreshesSidebarThreads({
    type: "thread_relationship",
    action: "created",
    threadId: "child-1",
    familyThreadId: "root-1",
  })).toBe(true);
  expect(refreshesSidebarThreads({
    type: "execution_graph",
    runId: "run-1",
    threadId: "thread-1",
    graphCursor: 7,
  })).toBe(true);
  expect(
    refreshesSidebarThreads({
      type: "automation",
      action: "fired",
      automationId: "automation-1",
      runId: "run-1",
    }),
  ).toBe(true);
  expect(
    refreshesSidebarThreads({
      type: "automation",
      action: "updated",
      automationId: "automation-1",
    }),
  ).toBe(false);
});
