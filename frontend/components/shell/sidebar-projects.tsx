"use client";

import { RiArrowDownSLine } from "@remixicon/react";
import { usePathname } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";

import { sidebarNativeAgentRows } from "@/components/session-ui/native-agent-rows";
import { chatTitle } from "@/components/shell/chat-title";
import { bookmarks } from "@/components/shell/sidebar-bookmarks-store";
import {
  type ProjectMenuControl,
  ProjectThreadList,
  ProjectThreadTree,
  type ProjectThread,
  type ProjectGroup as TreeProjectGroup,
} from "@/components/session-ui/project-thread-tree";
import { threadRowTimestamp } from "@/components/session-ui/thread-row";
import type { ThreadRelationship } from "@useagent/agent-client";
import { useOrgChanges } from "@/hooks/use-org-changes";
import { useSession } from "@/lib/auth";
import { loadRepoList } from "@/lib/repo-list";
import { cx } from "@/utils/cx";
import { relativeTimeShort } from "@/utils/format";
import { SidebarSectionToggle } from "./sidebar-nav";
import {
  foldedSectionsForUser,
  readFoldedSections,
  writeFoldedSections,
  type FoldedSections,
  type SidebarSection,
} from "./sidebar-section-fold";
import {
  dedupeProjectRepos,
  groupThreadsByProject,
  projectSidebarThreadFamilies,
  type ProjectGroup,
  type ProjectRepo,
  runPrimaryRepo,
  UNATTACHED_KEY,
  visibleProjectGroups,
} from "./sidebar-project-groups";
import { SidebarProjectMenu } from "./sidebar-project-menu";
import { SidebarThreadListLoading } from "./sidebar-thread-list-loading";
import { useSidebarThreads, useSidebarThreadsLoading } from "./sidebar-threads-provider";
import { useSidebarThreadRelationships } from "./sidebar-threads-provider";
import { effectiveThreadStatus } from "./thread-discovery";

const PROJECT_POLL_MS = 30_000;
const MAX_PROJECTS = 48;

const VISIBLE_PROJECTS = 5;
// Recent threads stay visible; the rest sit behind a "Show N more" disclosure so
// a long history never floods the rail (same cap as the previous rail).
const VISIBLE_THREADS = 6;
const STORAGE_KEY = "useagent.sidebar.project-expanded";

function storageKey(userId: string | null): string {
  return `${STORAGE_KEY}:${userId ?? "anonymous"}`;
}

/** Per-project expand overrides, best-effort (private mode / SSR safe). */
function readExpanded(userId: string | null): Record<string, boolean> {
  if (typeof window === "undefined") return {};
  try {
    window.localStorage.removeItem(STORAGE_KEY);
    const raw = window.localStorage.getItem(storageKey(userId));
    const parsed = raw ? (JSON.parse(raw) as unknown) : {};
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, boolean> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "boolean") out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

function writeExpanded(userId: string | null, value: Record<string, boolean>): void {
  try {
    window.localStorage.setItem(storageKey(userId), JSON.stringify(value));
  } catch {
    /* private mode / storage full - expand state is best-effort */
  }
}

/**
 * The project-nested thread rail, rendered with the native Board UI repos-tree
 * treatment (folder -> folder-open, grid-rows height animation, curved tree
 * connector, relative-time chips) and a per-project actions menu (hover kebab +
 * right-click). Data still comes from the two existing lanes - GET /api/repos
 * (the full project list) and the runs summary (threads + their repo) - folded
 * into project groups by `groupThreadsByProject`. No new endpoints.
 *
 * Thread status comes from AppShell's single SSE-refreshed snapshot; only the
 * repository catalog keeps its low-frequency recovery poll. Expansion state is
 * remembered per project in localStorage; by default the active thread's
 * project and the most recent project open.
 */
export function SidebarProjects() {
  const pathname = usePathname();
  const { session, loading: sessionLoading } = useSession();
  const [projects, setProjects] = useState<ProjectRepo[]>([]);
  const runs = useSidebarThreads();
  const threadsLoading = useSidebarThreadsLoading();
  const relationships = useSidebarThreadRelationships();
  const [overrides, setOverrides] = useState<Record<string, boolean>>({});
  const [showEmptyProjects, setShowEmptyProjects] = useState(false);
  const [showAllThreads, setShowAllThreads] = useState(false);
  const [loadedFolded, setLoadedFolded] = useState<{
    userId: string | null;
    value: FoldedSections;
  } | null>(null);

  const userId = session?.user.id ?? null;
  const folded = foldedSectionsForUser(loadedFolded, userId);

  useEffect(() => {
    if (sessionLoading) return;
    setOverrides(readExpanded(userId));
    setLoadedFolded({
      userId,
      value: readFoldedSections(
        () => typeof window === "undefined" ? null : window.localStorage,
        userId,
      ),
    });
  }, [sessionLoading, userId]);

  // Folding a section from its heading also drops its "Show N more" expansion,
  // so it reopens short instead of as the long list that was just closed.
  const foldSection = (section: SidebarSection) => {
    if (!folded) return;
    setLoadedFolded((prev) => {
      const current = foldedSectionsForUser(prev, userId);
      if (!current) return prev;
      const next = { ...current, [section]: !current[section] };
      writeFoldedSections(
        () => typeof window === "undefined" ? null : window.localStorage,
        userId,
        next,
      );
      return { userId, value: next };
    });
    if (!folded[section]) {
      if (section === "projects") setShowEmptyProjects(false);
      else setShowAllThreads(false);
    }
  };

  // The page's shared repository list on mount (the new-task picker reads the same
  // request); the poll and a provider connection change read it fresh.
  const loadProjects = useCallback(async (fresh = false) => {
    try {
      const repos = (await loadRepoList(fresh)).flatMap((repo): ProjectRepo[] => {
        if (repo.full_name.length === 0) return [];
        return [{ fullName: repo.full_name, name: repo.name && repo.name.length > 0 ? repo.name : repo.full_name }];
      });
      // Dedupe BEFORE capping: upstream duplicates collapsed in the DOM (React
      // keys) while still counting toward "Show N more" (release-audit bug).
      setProjects(dedupeProjectRepos(repos).slice(0, MAX_PROJECTS));
    } catch {
      // Ambient navigation stays quiet on authentication or fetch failures.
    }
  }, []);

  useOrgChanges((change) => {
    if (change.type === "provider_connection") void loadProjects(true);
  });

  useEffect(() => {
    void loadProjects();
    const id = setInterval(() => {
      void loadProjects(true);
    }, PROJECT_POLL_MS);
    return () => {
      clearInterval(id);
    };
  }, [loadProjects]);

  const families = useMemo(
    () => projectSidebarThreadFamilies(runs, relationships),
    [runs, relationships],
  );
  const groups = useMemo(
    () => groupThreadsByProject(families.roots, projects),
    [families.roots, projects],
  );

  // Default-open the active thread's project plus the most recent one; explicit
  // user toggles (stored) win over the default.
  const defaultExpanded = useMemo(() => {
    const set = new Set<string>();
    if (groups[0]) set.add(groups[0].key);
    const activeId = pathname.startsWith("/session/") ? pathname.slice("/session/".length) : null;
    const activeRelationship = activeId
      ? relationships.find((relationship) => relationship.threadId === activeId)
      : null;
    const activeRun = runs.find((run) =>
      run.id === (activeRelationship?.familyThreadId ?? activeId),
    );
    if (activeRun) set.add(runPrimaryRepo(activeRun) ?? UNATTACHED_KEY);
    return set;
  }, [groups, runs, relationships, pathname]);

  const isExpanded = (key: string) =>
    key in overrides ? overrides[key] : defaultExpanded.has(key);

  const toggle = (key: string) => {
    setOverrides((prev) => {
      const next = { ...prev, [key]: !isExpanded(key) };
      writeExpanded(userId, next);
      return next;
    });
  };

  // Fold a data group into the native tree view model: a title, the clean repo
  // name for the actions menu, and each thread's label + real relative-time chip
  // + active-state from the current route. Delegated children (a bot's thread
  // under the turn that handed it work) nest under their parent row.
  const toTree = useCallback(
    (list: readonly ProjectGroup[]): TreeProjectGroup[] => {
      const childRows = (parentId: string): ProjectThread[] =>
        (families.childrenByParent.get(parentId) ?? []).map((child: ThreadRelationship) => ({
          id: child.threadId,
          label: child.title,
          time: relativeTimeShort(child.latestActivityAt),
          status: child.status,
          engine: child.engine,
          model: child.model,
          isSelected: pathname === `/session/${child.threadId}`,
          children: childRows(child.threadId),
        }));
      return list.map((group) => ({
        key: group.key,
        label: group.name,
        fullName: group.fullName,
        threads: group.threads.map((run): ProjectThread => {
          return {
            id: run.id,
            label: chatTitle(run.prompt),
            time: relativeTimeShort(threadRowTimestamp(run)),
            status: effectiveThreadStatus(run),
            engine: run.engine,
            model: run.model,
            origin: run.connector ?? null,
            isSelected: pathname === `/session/${run.id}`,
            children: childRows(run.id),
            nativeChildren: sidebarNativeAgentRows(run),
          };
        }),
      }));
    },
    [families.childrenByParent, pathname],
  );

  // Projects with active threads stay in view; the long tail of empty repos sits
  // behind "Show N more" (they were flooding the rail); loose threads with no
  // project get their own bottom section with its own "Show N more".
  const activeProjects = useMemo(
    () => groups.filter((group) => group.fullName !== null && group.threads.length > 0),
    [groups],
  );
  const emptyProjects = useMemo(
    () => groups.filter((group) => group.fullName !== null && group.threads.length === 0),
    [groups],
  );
  const independentThreads = useMemo(
    () => groups.find((group) => group.key === UNATTACHED_KEY)?.threads ?? [],
    [groups],
  );
  const emptyProjectVisibility = useMemo(
    () => visibleProjectGroups(emptyProjects, VISIBLE_PROJECTS, showEmptyProjects),
    [emptyProjects, showEmptyProjects],
  );
  const displayedProjects = useMemo(
    () => [...activeProjects, ...emptyProjectVisibility.groups],
    [activeProjects, emptyProjectVisibility.groups],
  );

  const renderMenu = useCallback(
    (group: TreeProjectGroup, control: ProjectMenuControl) =>
      group.fullName ? (
        <SidebarProjectMenu group={group} isOpen={control.isOpen} setOpen={control.setOpen} />
      ) : null,
    [],
  );

  // Until the shell's first thread snapshot answers, hold the rows' space.
  if (threadsLoading) return <SidebarThreadListLoading />;
  if (groups.length === 0) return null;

  const visibleThreads = showAllThreads
    ? independentThreads
    : independentThreads.slice(0, VISIBLE_THREADS);
  const threadOverflow = independentThreads.length - visibleThreads.length;

  return (
    <>
      {displayedProjects.length > 0 && (
        <>
          <SidebarSectionToggle
            open={folded !== null && !folded.projects}
            onToggle={() => foldSection("projects")}
            controls="sidebar-projects-section"
          >
            Projects
          </SidebarSectionToggle>
          {folded !== null && !folded.projects && (
            <div id="sidebar-projects-section">
              <ProjectThreadTree
                groups={toTree(displayedProjects)}
                isExpanded={isExpanded}
                onToggle={toggle}
                threadHref={(thread) => `/session/${thread.id}`}
                renderMenu={renderMenu}
                onPinThread={(id) => bookmarks.add(userId, id)}
              />
            </div>
          )}
        </>
      )}

      {folded !== null && !folded.projects && (emptyProjectVisibility.hiddenCount > 0 || showEmptyProjects) ? (
        <button
          type="button"
          onClick={() => setShowEmptyProjects((value) => !value)}
          className="flex w-full items-center gap-1 rounded-lg px-2.5 py-1 text-caption-1-regular text-text-secondary outline-hidden transition-colors hover:bg-background-secondary-hover hover:text-text-primary focus-visible:bg-background-secondary-hover focus-visible:text-text-primary focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-border-focus-ring"
        >
          <RiArrowDownSLine aria-hidden className={cx("size-3.5 shrink-0", showEmptyProjects && "rotate-180")} />
          {showEmptyProjects ? "Show fewer" : `Show ${emptyProjectVisibility.hiddenCount} more`}
        </button>
      ) : null}

      {independentThreads.length > 0 && (
        <>
          <SidebarSectionToggle
            open={folded !== null && !folded.threads}
            onToggle={() => foldSection("threads")}
            controls="sidebar-threads-section"
          >
            Threads
          </SidebarSectionToggle>
          {folded !== null && !folded.threads && (
            <div id="sidebar-threads-section">
              <ProjectThreadList
                ariaLabel="Threads without a project"
                threads={toTree([{
                  key: UNATTACHED_KEY,
                  name: "No project",
                  fullName: null,
                  threads: visibleThreads,
                }])[0]?.threads ?? []}
                threadHref={(thread) => `/session/${thread.id}`}
                onPinThread={(id) => bookmarks.add(userId, id)}
              />
              <ul className="flex flex-col">
                {threadOverflow > 0 || showAllThreads ? (
                  <li>
                    <button
                      type="button"
                      onClick={() => setShowAllThreads((value) => !value)}
                      className="flex w-full items-center gap-1 rounded-lg px-2.5 py-1 text-caption-1-regular text-text-secondary outline-hidden transition-colors hover:bg-background-secondary-hover hover:text-text-primary focus-visible:bg-background-secondary-hover focus-visible:text-text-primary focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-border-focus-ring"
                    >
                      <RiArrowDownSLine aria-hidden className={cx("size-3.5 shrink-0", showAllThreads && "rotate-180")} />
                      {showAllThreads ? "Show fewer" : `Show ${threadOverflow} more`}
                    </button>
                  </li>
                ) : null}
              </ul>
            </div>
          )}
        </>
      )}
    </>
  );
}
