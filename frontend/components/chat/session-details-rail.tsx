"use client";

// The Details surface of the session rail: what the reference window keeps in
// its right panel. Environment (the project, the runtime, the branch), the
// task plan (the thread's latest todo list, or "No plan yet"), usage tiles and
// the outside domains named by loaded tool calls. Every value is read from the
// run rows and frames the thread already holds; a number the engine never
// reported reads "not reported" rather than a guess.

import { type ReactNode, useMemo } from "react";
import { PlanChecklist } from "@/components/agent-ui/plan-checklist";
import { modelLabel } from "@/components/chat/model-catalog";
import { MAX_THREAD_OUTBOUND_HOSTS, threadOutbound } from "@/components/chat/thread-outbound";
import { latestThreadPlan, type PlanTurn } from "@/components/chat/thread-plan";
import { threadUsage, type UsageTurn } from "@/components/chat/thread-usage";
import type { ApiRun } from "@/components/chat/types";
import { RunLocation } from "@/components/runners/run-location";
import { formatSubagentTokenCount } from "@/components/session-ui/agent-panel-row";
import { repoShortname, runGitRefs } from "@/components/session-ui/git-chip";
import { engineDisplayLabel } from "@/components/session-ui/provider-status-banner";
import { cx } from "@/utils/cx";

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="flex flex-col gap-2">
      <h3 className="text-mono-label text-text-tertiary">{title}</h3>
      {children}
    </section>
  );
}

function Row({
  label,
  children,
  longLabel = false,
}: {
  label: string;
  children: ReactNode;
  longLabel?: boolean;
}) {
  return (
    <div className="flex items-baseline justify-between gap-3 text-body-2-regular">
      <dt
        className={cx(longLabel ? "min-w-0 flex-1 break-words" : "shrink-0", "text-text-tertiary")}
      >
        {label}
      </dt>
      <dd
        className={cx(
          "min-w-0 text-right text-text-primary",
          longLabel ? "shrink-0 tabular-nums" : "truncate",
        )}
      >
        {children}
      </dd>
    </div>
  );
}

/** One usage tile: the number the engine reported, or that it reported none. */
function Tile({ label, value, testId }: { label: string; value: string | null; testId: string }) {
  return (
    <div
      data-testid={testId}
      className="flex min-w-0 flex-col gap-0.5 rounded-2xl bg-background-secondary-default px-3 py-2.5"
    >
      <span className="truncate text-caption-1-medium text-text-tertiary">{label}</span>
      <span
        className={cx(
          "truncate tabular-nums",
          value === null
            ? "text-body-2-regular text-text-tertiary"
            : "text-title-3-medium text-text-primary",
        )}
      >
        {value ?? "not reported"}
      </span>
    </div>
  );
}

export function SessionDetailsRail({
  root,
  newest,
  turns,
}: {
  /** The thread's root run: its repositories are inherited across the thread. */
  root: ApiRun;
  /** The thread's newest run: its engine, model and sandbox are the runtime. */
  newest: ApiRun;
  /** The thread's turns (the conversation's Turn satisfies both shapes). A turn
   *  known only by its outline stub (windowed loading) carries no steps yet. */
  turns: readonly (PlanTurn & UsageTurn & { readonly pendingOutline?: unknown })[];
}) {
  const refs = runGitRefs(root);
  const partial = turns.some((turn) => turn.pendingOutline);
  const project = refs.map((ref) => repoShortname(ref.repo)).join(", ");
  const branch = refs.flatMap((ref) => (ref.branch ? [ref.branch] : [])).join(", ");
  const plan = useMemo(() => latestThreadPlan(turns), [turns]);
  const usage = useMemo(() => threadUsage(turns), [turns]);
  const outbound = useMemo(() => threadOutbound(turns), [turns]);
  return (
    <div data-testid="session-details" className="flex h-full flex-col gap-6 overflow-y-auto p-4">
      {partial && (
        <p data-testid="details-partial" className="text-caption-1-regular text-text-tertiary">
          Older turns are still loading; the plan, usage totals, and network list cover the loaded
          ones.
        </p>
      )}
      <Section title="Environment">
        <dl className="flex flex-col gap-1.5 rounded-2xl bg-background-secondary-default px-3 py-2.5">
          <Row label="Project">{project || "No repository"}</Row>
          <Row label="Model">
            <span className="flex min-w-0 items-center justify-end gap-2">
              {/* The model is the one the plane asked the runtime for (the run
                  row); no runtime reports back which model answered, so the
                  rail says so instead of presenting the request as a fact. */}
              <span
                className="truncate"
                title="The model this task asked for. We are not told which model actually answered."
              >
                {engineDisplayLabel(newest.engine)} · {modelLabel(newest.model, newest.engine)}{" "}
                <span data-testid="runtime-model-requested" className="text-text-tertiary">
                  requested
                </span>
              </span>
              <RunLocation run={newest} />
            </span>
          </Row>
          <Row label="Branch">{branch || "Default branch"}</Row>
        </dl>
      </Section>
      <Section title="Task plan">
        {plan ? (
          <PlanChecklist title="Task plan" entries={plan} testId="details-plan" />
        ) : (
          <p data-testid="details-no-plan" className="text-body-2-regular text-text-tertiary">
            No plan yet
          </p>
        )}
      </Section>
      <Section title="Usage">
        <div className="grid grid-cols-3 gap-2">
          <Tile
            label="Input tokens"
            value={usage.inputTokens === null ? null : formatSubagentTokenCount(usage.inputTokens)}
            testId="usage-input"
          />
          <Tile
            label="Output tokens"
            value={usage.outputTokens === null ? null : formatSubagentTokenCount(usage.outputTokens)}
            testId="usage-output"
          />
          <Tile label="Tool calls" value={String(usage.toolCalls)} testId="usage-tool-calls" />
        </div>
      </Section>
      <Section title="Network">
        <p className="text-caption-1-regular text-text-tertiary">
          Domains the agent&apos;s tool calls named in a link to fetch, like api.github.com in a
          curl command. It is read from the command text, so it can miss some or list one that was
          only mentioned, and requests a program makes on its own are not seen here.
        </p>
        {outbound.hosts.length > 0 ? (
          <>
            <dl
              data-testid="details-network-list"
              className="flex flex-col gap-1.5 rounded-2xl bg-background-secondary-default px-3 py-2.5"
            >
              {outbound.hosts.map(({ host, count }) => (
                <Row key={host} label={host} longLabel>
                  {count}
                </Row>
              ))}
            </dl>
            {outbound.truncated && (
              <p className="text-caption-1-regular text-text-tertiary">
                Showing the {MAX_THREAD_OUTBOUND_HOSTS} most-named domains.
              </p>
            )}
          </>
        ) : (
          <p data-testid="details-network-empty" className="text-body-2-regular text-text-tertiary">
            No outside domains found in tool calls
          </p>
        )}
        {outbound.partlyRead && (
          <p
            data-testid="details-network-partly-read"
            className="text-caption-1-regular text-text-tertiary"
          >
            Some very long tool calls were read only in part.
          </p>
        )}
      </Section>
    </div>
  );
}
