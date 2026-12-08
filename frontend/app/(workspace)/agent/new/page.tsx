import type { Metadata } from "next";
import Link from "next/link";
import { runTitle } from "@/components/chat/types";
import { type DotTone, StatusDot } from "@/components/shared/status-dot";
import { threadActivityTimestamp } from "@/components/shell/thread-discovery";
import { backendFetch } from "@/lib/backend-fetch";
import { relativeTimeShort } from "@/utils/format";
import { FirstRunNotice } from "./first-run-notice";
import { NewTaskComposer } from "./new-task-composer";
import { fetchSkills } from "./skills-data";
import { shouldShowStarterTasks } from "./starter-tasks";
import { TourLauncher } from "./tour-launcher";

export const metadata: Metadata = {
  title: "New thread",
  description: "Start a direct conversation or a sandbox-backed task with UseAgent.",
};

interface RecentRun {
  id: string;
  prompt: string;
  status: string;
  created_at: string;
  updated_at: string;
  latest_created_at?: string;
  latest_updated_at?: string;
}

/** Three most-recent real runs for the "Recent tasks" list. Null on any
 * failure so the section simply doesn't render (never a broken card), and an
 * unanswered list is never read as "this person has no threads yet". */
async function fetchRecentRuns(): Promise<RecentRun[] | null> {
  try {
    const res = await backendFetch("/api/runs?view=summary&limit=3", { cache: "no-store" });
    if (!res.ok) return null;
    const data: unknown = await res.json();
    const runs = Array.isArray(data)
      ? (data as RecentRun[])
      : Array.isArray((data as { runs?: RecentRun[] })?.runs)
        ? (data as { runs: RecentRun[] }).runs
        : null;
    return runs;
  } catch {
    return null;
  }
}

const STATUS_DOT: Record<string, DotTone> = {
  completed: "success",
  running: "away",
  queued: "away",
  failed: "error",
};

function RecentTasks({ runs }: { runs: RecentRun[] }) {
  return (
    <section className="mt-8">
      <h2 className="text-mono-label px-1 text-text-tertiary">Recent tasks</h2>
      <div className="mt-2 flex flex-col gap-1">
        {runs.map((run) => (
          <Link
            key={run.id}
            href={`/session/${run.id}`}
            className="flex items-center gap-2.5 rounded-xl border border-border-button-default bg-background-primary-default px-3 py-2 outline-none transition-colors hover:bg-background-primary-hover focus-visible:ring-2 focus-visible:ring-border-focus-ring"
          >
            <StatusDot tone={STATUS_DOT[run.status] ?? "info"} />
            <span className="min-w-0 flex-1 truncate text-body-2-medium text-text-primary">
              {runTitle(run.prompt)}
            </span>
            <span className="shrink-0 text-caption-1-regular tabular-nums text-text-tertiary">
              {relativeTimeShort(threadActivityTimestamp(run))}
            </span>
          </Link>
        ))}
      </div>
    </section>
  );
}

export default async function NewTaskPage({
  searchParams,
}: {
  searchParams: Promise<{ repo?: string | string[]; prompt?: string | string[]; fork?: string | string[] }>;
}) {
  const params = await searchParams;
  const requestedRepo = params.repo;
  const initialRepository = typeof requestedRepo === "string" ? requestedRepo : null;
  // Deep-link prefill: surfaces like "Discuss PR" open the composer with the
  // prompt already drafted (e.g. the repo + PR number the agent should read).
  const initialPrompt = typeof params.prompt === "string" ? params.prompt : "";
  // "Fork from here" on a thread message: the key of the history it stashed.
  const forkKey = typeof params.fork === "string" ? params.fork : null;
  const [skills, recentRuns] = await Promise.all([fetchSkills(), fetchRecentRuns()]);
  const showStarters = shouldShowStarterTasks(recentRuns);

  return (
    <div className="flex min-h-full flex-col items-center px-4 sm:px-6">
        <div className="w-full max-w-3xl py-10 sm:py-14">
          <div className="flex flex-col items-center gap-3 text-center">
            <p className="text-mono-label text-text-tertiary">New thread</p>
            <h1 className="text-display-xs text-text-primary">What do you want done?</h1>
          </div>

          <div className="mt-8">
            <FirstRunNotice />
            <NewTaskComposer
              skills={skills}
              initialRepository={initialRepository}
              initialPrompt={initialPrompt}
              forkKey={forkKey}
              showStarters={showStarters}
            />
          </div>

          {recentRuns && recentRuns.length > 0 ? <RecentTasks runs={recentRuns} /> : null}
          <TourLauncher newUser={showStarters} />
        </div>
      </div>
  );
}
