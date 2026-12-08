import {
  RiArrowRightLine,
  RiFileChartLine,
  RiGlobalLine,
  RiSlideshowLine,
  RiTableLine,
} from "@remixicon/react";
import type { ComponentType } from "react";

export interface StarterTask {
  id: string;
  prompt: string;
  icon: ComponentType<{ className?: string; "aria-hidden"?: boolean | "true" | "false" }>;
}

export const STARTER_TASKS: readonly StarterTask[] = [
  {
    id: "portfolio",
    prompt:
      "Build a clean one-page personal portfolio site with my bio, projects, and contact links, and share a preview link.",
    icon: RiGlobalLine,
  },
  {
    id: "comparison-table",
    prompt:
      "Search the web for the top five note-taking apps and build a comparison table of their pricing and features.",
    icon: RiTableLine,
  },
  {
    id: "slide-deck",
    prompt:
      "Create a five-slide presentation explaining how solar energy works, with clear headlines and speaker notes.",
    icon: RiSlideshowLine,
  },
  {
    id: "csv-cleanup",
    prompt:
      "Clean a CSV file by removing duplicate rows, fixing inconsistent dates, and summarizing the key trends.",
    icon: RiFileChartLine,
  },
];

/** Starter suggestions appear only once recent runs have loaded cleanly and the account has none. */
export function shouldShowStarterTasks(recentRuns: readonly unknown[] | null | undefined): boolean {
  return Array.isArray(recentRuns) && recentRuns.length === 0;
}

export function StarterTasks({
  onSelect,
  disabled = false,
}: {
  onSelect: (prompt: string) => void;
  disabled?: boolean;
}) {
  return (
    <section className="mt-8" aria-labelledby="starter-tasks-heading">
      <h2 id="starter-tasks-heading" className="text-mono-label px-1 text-text-tertiary">
        Try a starter task
      </h2>
      <div className="mt-2 flex flex-col gap-1">
        {STARTER_TASKS.map((task) => {
          const Icon = task.icon;
          return (
            <button
              key={task.id}
              type="button"
              disabled={disabled}
              onClick={() => onSelect(task.prompt)}
              className="flex w-full cursor-pointer items-start gap-2.5 rounded-xl border border-border-button-default bg-background-primary-default px-3 py-2 text-left outline-none transition-colors hover:bg-background-primary-hover focus-visible:ring-2 focus-visible:ring-border-focus-ring disabled:cursor-not-allowed disabled:opacity-60 sm:items-center"
            >
              <Icon
                className="mt-0.5 size-3.5 shrink-0 text-text-secondary sm:mt-0"
                aria-hidden="true"
              />
              <span className="min-w-0 flex-1 text-body-2-medium text-text-primary">
                {task.prompt}
              </span>
              <RiArrowRightLine
                className="mt-0.5 size-3.5 shrink-0 text-text-tertiary sm:mt-0"
                aria-hidden="true"
              />
            </button>
          );
        })}
      </div>
    </section>
  );
}
