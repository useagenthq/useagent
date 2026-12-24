"use client";

import {
  RiArrowDownSLine,
  RiDeleteBinLine,
  RiEditLine,
  RiHistoryLine,
  RiMore2Line,
  RiPlayLine,
  RiPlayMiniLine,
} from "@remixicon/react";
import { useState } from "react";
import { Chip } from "@/components/base/badges/chip";
import { Button } from "@/components/base/buttons/button";
import {
  Dropdown,
  DropdownDivider,
  DropdownItem,
  DropdownPopover,
  DropdownTrigger,
} from "@/components/base/dropdown/dropdown";
import { Switch } from "@/components/base/switch/switch";
import { engineLabel } from "@/components/chat/types";
import { REVEAL_ON_HOVER } from "@/components/customize/list-row";
import { cx } from "@/utils/cx";
import { InlineDeleteConfirm } from "@/components/shared/inline-delete-confirm";
import { relativeTime } from "@/utils/format";
import {
  cadenceLabel,
  lastRunAt,
  runsOnCadence,
  scheduleZone,
  type ScheduleRecord,
} from "./schedules-data";

/**
 * One automation as a compact, stable-height list row: name + status chip,
 * instructions clamped to one line, and a single caption meta line (cadence,
 * mono cron, timezone, agent, last firing). The green edge bar is the semantic
 * "live" marker. The chevron reveals the full instructions plus the quieter
 * metadata (model, skill pin, repos); every action stays wired exactly - run,
 * enable toggle, history, edit, delete with inline confirm.
 */
export function AutomationCard({
  schedule,
  running,
  mutating,
  onToggle,
  onRunNow,
  onHistory,
  onEdit,
  onDelete,
}: {
  schedule: ScheduleRecord;
  running: boolean;
  mutating: boolean;
  onToggle: (id: string, enabled: boolean) => void;
  onRunNow: (id: string) => void;
  onHistory: (schedule: ScheduleRecord) => void;
  onEdit: (schedule: ScheduleRecord) => void;
  onDelete: (id: string) => Promise<void>;
}) {
  const [expanded, setExpanded] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const busy = running || mutating;
  const cadence = cadenceLabel(schedule.cron);
  const lastRun = lastRunAt(schedule);
  const live = runsOnCadence(schedule);
  const status = live ? "Active" : schedule.enabled ? "Not running" : "Paused";

  return (
    <article className="group/customize relative border-b border-border-button-default bg-background-primary-default transition-colors last:border-b-0 hover:bg-background-secondary-default/50">
      <div
        className={cx(
          "absolute inset-y-3 left-0 w-0.5 rounded-r-full",
          live ? "bg-green-500" : "bg-transparent",
        )}
        aria-hidden
      />

      <div className="flex items-center gap-3 py-3 pl-4 pr-4 sm:pl-5 sm:pr-5">
        <button
          type="button"
          onClick={() => setExpanded((value) => !value)}
          aria-expanded={expanded}
          aria-label={`${expanded ? "Collapse" : "Expand"} ${schedule.name}`}
          className="flex size-6 shrink-0 items-center justify-center rounded-md text-foreground-icon-tertiary outline-none transition-colors hover:bg-background-tertiary-default hover:text-text-primary focus-visible:ring-2 focus-visible:ring-border-focus-ring"
        >
          <RiArrowDownSLine
            className={cx("size-4 transition-transform duration-200", expanded && "rotate-180")}
            aria-hidden
          />
        </button>

        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h2 className="truncate text-body-medium text-text-primary">{schedule.name}</h2>
            <Chip variant="caption" color={live ? "lime" : "neutral"} className="shrink-0">
              {status}
            </Chip>
          </div>
          <p className="mt-0.5 line-clamp-1 text-caption-1-regular text-text-secondary">
            {schedule.prompt}
          </p>
          <p className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-caption-1-regular text-text-tertiary">
            {cadence !== schedule.cron && (
              <>
                <span className="text-text-secondary">{cadence}</span>
                <span aria-hidden>·</span>
              </>
            )}
            <code className="rounded bg-background-tertiary-default px-1 font-mono text-caption-2-regular text-text-secondary">
              {schedule.cron}
            </code>
            <span aria-hidden>·</span>
            <span>{scheduleZone(schedule)}</span>
            <span aria-hidden>·</span>
            <span>{engineLabel(schedule.engine)}</span>
            <span aria-hidden>·</span>
            <span>
              {lastRun ? `Ran ${relativeTime(lastRun)}` : "Not run yet"}
            </span>
          </p>
          {schedule.last_result && (
            <p className="mt-1 text-caption-1-regular text-text-error-primary">{schedule.last_result}</p>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <Button
            variant="ghost"
            size="xs"
            className={cx(
              "hidden rounded-full sm:inline-flex",
              REVEAL_ON_HOVER,
              running && "opacity-100",
            )}
            leadingIcon={RiPlayMiniLine}
            disabled={busy}
            onClick={() => onRunNow(schedule.id)}
            aria-label={`Run ${schedule.name} now`}
          >
            {running ? "Starting" : "Run now"}
          </Button>
          <Switch
            size="sm"
            isSelected={schedule.enabled}
            isDisabled={mutating}
            onChange={(enabled) => onToggle(schedule.id, enabled)}
            aria-label={`${schedule.name} ${status.toLowerCase()}`}
          />
          <Dropdown isOpen={menuOpen} onOpenChange={setMenuOpen}>
            <DropdownTrigger
              aria-label={`More actions for ${schedule.name}`}
              className={cx(
                "flex size-8 items-center justify-center rounded-lg text-foreground-icon-tertiary transition-colors hover:bg-background-tertiary-default hover:text-text-primary",
                REVEAL_ON_HOVER,
                menuOpen && "opacity-100",
              )}
            >
              <RiMore2Line className="size-4" aria-hidden />
            </DropdownTrigger>
            <DropdownPopover aria-label={`Actions for ${schedule.name}`} placement="bottom end" className="w-56">
              <DropdownItem
                className={cx(busy && "pointer-events-none opacity-50")}
                onSelect={() => {
                  setMenuOpen(false);
                  if (!busy) onRunNow(schedule.id);
                }}
              >
                <RiPlayLine className="size-4 shrink-0 text-foreground-icon-secondary" aria-hidden />
                <span className="text-body-2-medium">Run now</span>
              </DropdownItem>
              <DropdownItem
                onSelect={() => {
                  setMenuOpen(false);
                  onHistory(schedule);
                }}
              >
                <RiHistoryLine className="size-4 shrink-0 text-foreground-icon-secondary" aria-hidden />
                <span className="text-body-2-medium">View history</span>
              </DropdownItem>
              <DropdownItem
                onSelect={() => {
                  setMenuOpen(false);
                  onEdit(schedule);
                }}
              >
                <RiEditLine className="size-4 shrink-0 text-foreground-icon-secondary" aria-hidden />
                <span className="text-body-2-medium">Edit automation</span>
              </DropdownItem>
              <DropdownDivider />
              <DropdownItem
                className="text-text-error-primary"
                onSelect={() => {
                  setMenuOpen(false);
                  setConfirmingDelete(true);
                }}
              >
                <RiDeleteBinLine className="size-4 shrink-0" aria-hidden />
                <span className="text-body-2-medium">Delete</span>
              </DropdownItem>
            </DropdownPopover>
          </Dropdown>
        </div>
      </div>

      {expanded && (
        <div className="border-t border-border-button-default pb-4 pl-13 pr-4 pt-3 sm:pl-14 sm:pr-5">
          <p className="text-mono-label text-text-tertiary">Instructions</p>
          <p className="mt-1.5 whitespace-pre-wrap text-body-2-regular text-text-secondary">
            {schedule.prompt}
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-1.5">
            <Chip variant="caption" color="soft">{schedule.model || "Default model"}</Chip>
            {schedule.skill_id && (
              <Chip variant="caption" color="soft">Skill v{schedule.skill_version ?? "?"}</Chip>
            )}
            {schedule.repos.map((repo) => (
              <Chip key={repo} variant="caption" color="soft">
                {repo}
              </Chip>
            ))}
          </div>
        </div>
      )}

      {confirmingDelete && (
        <InlineDeleteConfirm
          question="Delete this automation?"
          consequence="Existing runs stay in Active runs. The cadence and its history are removed."
          busy={mutating}
          onCancel={() => setConfirmingDelete(false)}
          onConfirm={() => void onDelete(schedule.id)}
        />
      )}
    </article>
  );
}
