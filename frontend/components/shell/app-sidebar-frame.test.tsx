import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { RiBook3Line } from "@remixicon/react";
import {
  AppRouterContext,
  type AppRouterInstance,
} from "next/dist/shared/lib/app-router-context.shared-runtime";
import { PathnameContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SidebarProvider } from "@/components/sidebar-kit/sidebar";
import { TooltipProvider } from "@/components/sidebar-kit/tooltip";
import { AppShell } from "./app-shell";
import { AppSidebarFrame, NavRoutes } from "./app-sidebar-frame";
import { SidebarThreadsProvider } from "./sidebar-threads-provider";
import { ThreadSidebar } from "./thread-sidebar";
import { sessionUserProfile } from "./user-menu";

const router = {
  push() {},
  replace() {},
  refresh() {},
  back() {},
  forward() {},
  prefetch() {},
} as unknown as AppRouterInstance;

function renderSidebar(node: ReactNode, defaultOpen = false): string {
  return renderToStaticMarkup(
    <AppRouterContext.Provider value={router}>
      <PathnameContext.Provider value="/artifacts">
        <TooltipProvider>
          <SidebarThreadsProvider>
            <SidebarProvider defaultOpen={defaultOpen}>{node}</SidebarProvider>
          </SidebarThreadsProvider>
        </TooltipProvider>
      </PathnameContext.Provider>
    </AppRouterContext.Provider>,
  );
}

const renderCollapsed = (node: ReactNode) => renderSidebar(node);

describe("collapsed application sidebar", () => {
  test("keeps real search mounted and grouped routes labelled and navigable", () => {
    const routes = [
      {
        id: "library",
        title: "Library",
        icon: RiBook3Line,
        href: "/artifacts",
        active: true,
        subs: [{ title: "Artifacts", href: "/artifacts", icon: RiBook3Line }],
      },
    ];
    const navHtml = renderCollapsed(<NavRoutes routes={routes} />);
    expect(navHtml).toContain('href="/artifacts"');
    expect(navHtml).toContain('aria-label="Library"');
    expect(navHtml).toContain('aria-current="page"');
    const railLink = navHtml.match(/<a[^>]*aria-label="Library"[^>]*>/)?.[0] ?? "";
    expect(railLink).toContain("outline-hidden");
    expect(railLink).not.toContain("outline-none");
    expect(railLink).toContain("focus-visible:bg-background-secondary-hover");
    expect(railLink).toContain("focus-visible:text-text-primary");
    expect(railLink).toContain("focus-visible:ring-2");
    expect(railLink).toContain("focus-visible:ring-inset");
    expect(railLink).toContain("focus-visible:ring-border-focus-ring");
    const frameHtml = renderCollapsed(<AppSidebarFrame>Navigation</AppSidebarFrame>);
    expect(frameHtml).toContain('aria-label="Search"');
    expect(frameHtml).toContain('aria-label="Open account menu"');
  });

  test("group triggers use the same inset focus surface while expanded", () => {
    const routes = [
      {
        id: "library",
        title: "Library",
        icon: RiBook3Line,
        href: "/artifacts",
        subs: [{ title: "Artifacts", href: "/artifacts", icon: RiBook3Line, active: true }],
      },
    ];
    const html = renderSidebar(<NavRoutes routes={routes} />, true);
    const trigger = html.match(/<button[^>]*aria-expanded="true"[^>]*>/)?.[0] ?? "";

    expect(trigger).toContain("outline-hidden");
    expect(trigger).not.toContain("outline-none");
    expect(trigger).toContain("focus-visible:bg-background-secondary-hover");
    expect(trigger).toContain("focus-visible:text-text-primary");
    expect(trigger).toContain("focus-visible:ring-2");
    expect(trigger).toContain("focus-visible:ring-inset");
    expect(trigger).toContain("focus-visible:ring-border-focus-ring");
  });

  test("project disclosures and collapsed thread buttons share the inset focus recipe", () => {
    const projects = readFileSync(new URL("./sidebar-projects.tsx", import.meta.url), "utf8");
    const projectRows = projects
      .split("\n")
      .filter(
        (line) =>
          line.includes('className="flex w-full') && line.includes("focus-visible:ring-inset"),
      );
    expect(projectRows).toHaveLength(2);
    for (const row of projectRows) {
      expect(row).toContain("outline-hidden");
      expect(row).not.toContain("outline-none");
      expect(row).toContain("focus-visible:bg-background-secondary-hover");
      expect(row).toContain("focus-visible:text-text-primary");
      expect(row).toContain("focus-visible:ring-2");
      expect(row).toContain("focus-visible:ring-inset");
      expect(row).toContain("focus-visible:ring-border-focus-ring");
    }

    const threadSidebar = readFileSync(new URL("./thread-sidebar.tsx", import.meta.url), "utf8");
    const collapsedThread =
      threadSidebar
        .split("\n")
        .find((line) => line.includes('className="justify-center rounded-2lg')) ?? "";
    expect(collapsedThread).toContain("outline-hidden");
    expect(collapsedThread).not.toContain("outline-none");
    expect(collapsedThread).toContain("focus-visible:bg-background-secondary-hover");
    expect(collapsedThread).toContain("focus-visible:text-text-primary");
    expect(collapsedThread).toContain("focus-visible:ring-2");
    expect(collapsedThread).toContain("focus-visible:ring-inset");
    expect(collapsedThread).toContain("focus-visible:ring-border-focus-ring");
  });

  test("does not advertise Bots before the capability catalog loads", () => {
    expect(renderCollapsed(<ThreadSidebar active="bots" />)).not.toContain('href="/bots"');
  });

  test("uses one main landmark for the bounded page scroll area", () => {
    const html = renderCollapsed(<AppShell sidebar={<aside>Navigation</aside>}>Page</AppShell>);
    expect(html.match(/<main(?:\s|>)/g)).toHaveLength(1);
    expect(html).toContain('<div data-slot="sidebar-inset"');
    expect(html).toContain('<main id="main-content"');
  });

  test("uses the backend session identity for the menu and footer", () => {
    expect(
      sessionUserProfile(
        {
          user: {
            id: "user-1",
            name: "Abhishek Agarwal",
            email: "abhishek@example.com",
            image: "https://img.example/avatar.png",
          },
          session: { activeOrganizationId: "org-1" },
        },
        false,
      ),
    ).toEqual({
      name: "Abhishek Agarwal",
      email: "abhishek@example.com",
      image: "https://img.example/avatar.png",
      loaded: true,
      signedIn: true,
    });

    const loadingHtml = renderSidebar(<AppSidebarFrame>Navigation</AppSidebarFrame>, true);
    expect(loadingHtml).toContain("Account");
    expect(loadingHtml).toContain("Loading account...");
    expect(loadingHtml).not.toContain("Guest");
  });
});

describe("brand row", () => {
  test("the word sits close to the mark when expanded; the collapsed rail keeps the mark alone", () => {
    // The mark's 300-unit box carries about 5px of its own whitespace on each
    // side at size-8, so the row's own gap is 6px (gap-1.5), not 10px.
    const expanded = renderSidebar(<AppSidebarFrame>Navigation</AppSidebarFrame>, true);
    const row = expanded.match(/<a[^>]*aria-label="UseAgent new thread"[^>]*>/)?.[0] ?? "";
    expect(row).toContain("gap-1.5");
    expect(row).not.toContain("gap-2.5");
    expect(expanded).toContain(">UseAgent<");
    const collapsed = renderCollapsed(<AppSidebarFrame>Navigation</AppSidebarFrame>);
    const rail = collapsed.match(/<a[^>]*aria-label="UseAgent new thread"[^>]*>/)?.[0] ?? "";
    expect(rail).toContain("justify-center px-0");
    expect(collapsed).not.toContain(">UseAgent<");
  });
});
