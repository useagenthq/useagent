import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import TasksLoading from "@/app/(library)/tasks/loading";
import NewTaskLoading from "@/app/(workspace)/agent/new/loading";
import SettingsLoading from "@/app/(workspace)/settings/loading";
import { SettingsRowsLoading } from "@/app/(workspace)/settings/settings-loading";
import BotDetailLoading from "@/app/bots/[id]/loading";
import BotsLoading from "@/app/bots/(index)/loading";
import { BotsRosterLoading } from "./bots-roster-loading";
import { SidebarThreadListLoading } from "./sidebar-thread-list-loading";

const FRONTEND_ROOT = resolve(import.meta.dir, "..", "..");

function count(html: string, marker: string): number {
  return html.split(marker).length - 1;
}

test("each scoped route has a loading file that exports a renderable component", () => {
  const routes = [
    "app/(workspace)/agent/new/loading.tsx",
    "app/(workspace)/settings/loading.tsx",
    "app/bots/(index)/loading.tsx",
    "app/bots/[id]/loading.tsx",
    "app/(library)/tasks/loading.tsx",
  ];

  for (const route of routes) expect(existsSync(resolve(FRONTEND_ROOT, route))).toBeTrue();
  for (const Loading of [
    NewTaskLoading,
    SettingsLoading,
    BotsLoading,
    BotDetailLoading,
    TasksLoading,
  ]) {
    expect(typeof Loading).toBe("function");
    expect(renderToStaticMarkup(<Loading />)).toContain('role="status"');
  }
});

test("the new-thread shell reserves the composer and three recent rows", () => {
  const html = renderToStaticMarkup(<NewTaskLoading />);
  expect(html).toContain('<span class="sr-only">Loading new thread</span>');
  expect(html).toContain("max-w-3xl py-10 sm:py-14");
  expect(html).toContain("data-skeleton-composer");
  expect(count(html, "data-skeleton-row")).toBe(3);
});

test("the task shell reserves controls and all three board columns", () => {
  const html = renderToStaticMarkup(<TasksLoading />);
  expect(html).toContain('<span class="sr-only">Loading tasks</span>');
  expect(html).toContain("max-w-[1100px] px-6 py-8 sm:px-10 sm:py-10");
  expect(count(html, "data-skeleton-column")).toBe(3);
  expect(count(html, "data-skeleton-row")).toBe(6);
});

test("the bots shell reserves five roster rows and the onboarding pane", () => {
  const html = renderToStaticMarkup(<BotsLoading />);
  expect(html).toContain('<span class="sr-only">Loading bots page</span>');
  expect(count(html, "data-skeleton-row")).toBe(5);
  expect(html).toContain("h-36 w-48");
});

test("the streamed bots roster has visible status text for screen readers", () => {
  const html = renderToStaticMarkup(<BotsRosterLoading />);
  expect(html).toContain('<span class="sr-only">Loading bots</span>');
});

test("the bot detail route keeps the generic page loading state", () => {
  const html = renderToStaticMarkup(<BotDetailLoading />);
  expect(html).toContain('<span class="sr-only">Loading page</span>');
  expect(html).not.toContain("Loading bots page");
  expect(html).not.toContain("data-skeleton-row");
});

test("the settings shell reserves the rail and eight public section cards", () => {
  const html = renderToStaticMarkup(<SettingsLoading />);
  expect(html).toContain('<span class="sr-only">Loading settings</span>');
  expect(count(html, "data-skeleton-section")).toBe(8);
  expect(count(html, "data-skeleton-row")).toBe(24);
});

test("the sidebar shell uses five rows with the real thread-row height", () => {
  const html = renderToStaticMarkup(<SidebarThreadListLoading />);
  expect(html).toContain('<span class="sr-only">Loading sidebar threads</span>');
  expect(count(html, "data-skeleton-row")).toBe(5);
  expect(count(html, "h-8")).toBeGreaterThanOrEqual(6);
});

test("settings row shells cover column and avatar layouts", () => {
  const columns = renderToStaticMarkup(
    <SettingsRowsLoading label="Loading columns" rows={4} columns />,
  );
  const avatars = renderToStaticMarkup(
    <SettingsRowsLoading label="Loading people" rows={3} avatars />,
  );

  expect(columns).toContain("sm:grid-cols-2");
  expect(columns).toContain('<span class="sr-only">Loading columns</span>');
  expect(columns).not.toContain("aria-label");
  expect(count(columns, "data-skeleton-row")).toBe(4);
  expect(count(avatars, "size-10")).toBe(3);
  expect(count(avatars, "data-skeleton-row")).toBe(3);
});
