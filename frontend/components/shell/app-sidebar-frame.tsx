"use client";

// The app sidebar frame follows the "Dashboard Inset" sidebar block on
// blocks.so (MIT), on the vendored sidebar primitives in components/sidebar-kit.
// The page is an inset card beside a rail that folds to icons. The rows inside
// the frame are this product's own nav rows and tokens.

import {
  type RemixiconComponentType,
  RiArrowDownSLine,
  RiExpandUpDownLine,
} from "@remixicon/react";
import Link from "next/link";
import type { ReactNode } from "react";
import { useState } from "react";
import { Avatar } from "@/components/base/avatar/avatar";
import { OrbitKnotMark } from "@/components/foundations/brand/orbit-knot-mark";
import { useRailFolded } from "@/components/shell/rail-folded";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/sidebar-kit/collapsible";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarTrigger,
} from "@/components/sidebar-kit/sidebar";
import { cn } from "@/lib/utils";
import { SearchCommand } from "./search-command";
import { NAV_ICON_TONE, type NavIconTone, SidebarNavItem } from "./sidebar-nav";
import { TaskSoundToggle } from "./task-sound-toggle";
import { ThemeToggle } from "./theme-toggle";
import { UserMenu } from "./user-menu";
import { useWorkingSignal } from "./working-signal";

export type Route = {
  id: string;
  title: string;
  icon: RemixiconComponentType;
  href: string;
  active?: boolean;
  /** Set false for a destination whose layout runs a backend loader: a viewport
   * prefetch would re-run it on every router refresh and cache its seed. */
  prefetch?: boolean;
  /** Brand tint for the icon, as on the previous rail. */
  tone?: NavIconTone;
  trailing?: ReactNode;
  /** A group: expanded, the row opens these rows underneath instead of navigating. */
  subs?: { title: string; href: string; icon: RemixiconComponentType; active?: boolean }[];
};

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const letters = parts.slice(0, 2).map((part) => part[0]?.toUpperCase() ?? "");
  return letters.join("") || "U";
}

/** A group row in the nav-row recipe: same padding, tone and type as a
 * SidebarNavItem, with a chevron, opening its rows underneath. */
function NavGroup({ route }: { route: Route }) {
  const Icon = route.icon;
  const [open, setOpen] = useState(route.subs?.some((sub) => sub.active) ?? false);
  return (
    <Collapsible className="w-full" onOpenChange={setOpen} open={open}>
      <CollapsibleTrigger
        className={cn(
          "flex w-full items-center gap-2 rounded-2lg px-2.5 py-1.5 text-body-2-medium outline-hidden transition-colors focus-visible:bg-background-secondary-hover focus-visible:text-text-primary focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-border-focus-ring",
          "text-text-secondary hover:bg-background-secondary-hover hover:text-text-primary",
        )}
      >
        <span className="flex w-4 shrink-0 items-center justify-center">
          <Icon
            className={cn(
              "size-3.5 shrink-0",
              route.tone ? NAV_ICON_TONE[route.tone] : "text-text-secondary",
            )}
            aria-hidden
          />
        </span>
        <span className="min-w-0 flex-1 truncate text-left">{route.title}</span>
        <RiArrowDownSLine
          className={cn(
            "size-4 shrink-0 text-text-secondary transition-transform",
            open && "rotate-180",
          )}
          aria-hidden
        />
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="flex flex-col pl-6">
          {route.subs?.map((sub) => (
            <SidebarNavItem
              key={sub.title}
              href={sub.href}
              icon={sub.icon}
              label={sub.title}
              active={sub.active}
            />
          ))}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

/** The rail's nav rows: the product's SidebarNavItem when expanded, tinted
 * icon buttons with tooltips when folded. */
export function NavRoutes({ routes }: { routes: Route[] }) {
  const isCollapsed = useRailFolded();

  return (
    <SidebarMenu className={cn("gap-0", isCollapsed && "items-center gap-1")}>
      {routes.map((route) => {
        const Icon = route.icon;
        return (
          <SidebarMenuItem key={route.id} className={cn(isCollapsed && "w-8")}>
            {!isCollapsed && route.subs?.length ? (
              <NavGroup route={route} />
            ) : isCollapsed ? (
              <SidebarMenuButton
                className={cn(
                  "justify-center rounded-2lg outline-hidden focus-visible:bg-background-secondary-hover focus-visible:text-text-primary focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-border-focus-ring",
                  route.active
                    ? "bg-background-secondary-hover text-text-primary"
                    : "text-text-secondary hover:bg-background-secondary-hover hover:text-text-primary",
                )}
                isActive={route.active}
                render={
                  <Link
                    href={route.href}
                    prefetch={route.prefetch}
                    aria-label={route.title}
                    aria-current={route.active ? "page" : undefined}
                  />
                }
                tooltip={route.title}
              >
                <Icon
                  className={cn(
                    "size-4",
                    route.active
                      ? "text-text-primary"
                      : route.tone
                        ? NAV_ICON_TONE[route.tone]
                        : "text-text-secondary",
                  )}
                  aria-hidden
                />
              </SidebarMenuButton>
            ) : (
              <SidebarNavItem
                href={route.href}
                prefetch={route.prefetch}
                icon={Icon}
                tone={route.tone}
                label={route.title}
                active={route.active}
                trailing={route.trailing}
              />
            )}
          </SidebarMenuItem>
        );
      })}
    </SidebarMenu>
  );
}

/** The footer card is the trigger of the account menu (identity header,
 * Settings, Apps, Log out), so it opens exactly as before. */
export function UserFooter() {
  const isCollapsed = useRailFolded();

  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <UserMenu
          trigger={({ name, email, image }) => (
            <span
              className={cn(
                "flex w-full items-center gap-2.5 rounded-2lg px-2.5 py-2 transition-colors hover:bg-background-secondary-hover",
                isCollapsed && "justify-center px-0",
              )}
            >
              <Avatar
                alt={name}
                color="pink"
                initials={initials(name)}
                size="md"
                src={image ?? undefined}
              />
              {!isCollapsed && (
                <>
                  <span className="grid min-w-0 flex-1 text-left leading-tight">
                    <span className="truncate text-body-2-medium text-text-primary">{name}</span>
                    <span className="truncate text-caption-1-regular text-text-secondary">
                      {email}
                    </span>
                  </span>
                  <RiExpandUpDownLine
                    className="ml-auto size-4 shrink-0 text-text-secondary"
                    aria-hidden
                  />
                </>
              )}
            </span>
          )}
        />
      </SidebarMenuItem>
    </SidebarMenu>
  );
}

/**
 * The frame every app sidebar shares: brand, theme toggle and the collapse
 * trigger in the header, the search row, the account card in the footer. Each
 * sidebar puts its own rows in between.
 */
export function AppSidebarFrame({
  label = "UseAgent",
  children,
}: {
  /** The word beside the brand mark, e.g. "UseAgent" or "Customize". */
  label?: string;
  children: ReactNode;
}) {
  const isCollapsed = useRailFolded();
  const working = useWorkingSignal();

  return (
    <Sidebar collapsible="icon" variant="inset">
      <SidebarHeader
        className={cn(
          "flex md:pt-2",
          isCollapsed
            ? "flex-row items-center justify-between gap-y-3 px-0 md:flex-col md:items-center md:justify-start"
            : "flex-row items-center justify-between px-2",
        )}
      >
        <Link
          aria-label="UseAgent new thread"
          className={cn(
            // gap-1.5, not gap-2.5: the mark's 300-unit box keeps about 5px of
            // its own whitespace on each side at size-8 (the path spans units
            // 52 to 248), so the word already sits that much further out.
            "flex items-center gap-1.5 rounded-2lg py-1.5 text-text-primary outline-none transition-colors hover:bg-background-secondary-hover focus-visible:ring-2 focus-visible:ring-border-focus-ring",
            isCollapsed ? "justify-center px-0" : "px-2",
          )}
          href="/agent/new"
        >
          <OrbitKnotMark className="size-8" active={working} />
          {!isCollapsed && <span className="truncate text-body-2-medium">{label}</span>}
        </Link>
        <div
          className={cn(
            "flex items-center gap-1",
            isCollapsed ? "flex-row md:flex-col-reverse" : "flex-row",
          )}
        >
          {!isCollapsed && <TaskSoundToggle />}
          {!isCollapsed && <ThemeToggle />}
          <SidebarTrigger className="rounded-2lg text-foreground-icon-secondary hover:bg-background-secondary-hover hover:text-foreground-icon-primary" />
        </div>
      </SidebarHeader>
      <SidebarContent
        className={cn("gap-1 pt-0.5 pb-3", isCollapsed ? "items-center px-0" : "px-2")}
      >
        <SearchCommand compact={isCollapsed} />
        {children}
      </SidebarContent>
      <SidebarFooter className={cn("pb-2", isCollapsed ? "items-center px-0" : "px-2")}>
        <UserFooter />
      </SidebarFooter>
    </Sidebar>
  );
}
