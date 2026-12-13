"use client";

// Vendored from T3 Code (https://t3.chat - T3 Tools Inc), MIT License.
// Copyright (c) 2026 T3 Tools Inc. Upstream commit 7c1bdd6e1.
//
// Source: apps/web/src/components/chat/ThreadErrorBanner.tsx (the prominent
// dismissible thread-failure alert + its session-scoped dismissal helpers: a
// dismissal is remembered per thread key + message, so navigating away to a
// thread with no error cannot resurrect the banner, while a DIFFERENT error on
// the same thread still appears).
//
// Port notes:
// - Their shadcn Alert/Button/Tooltip -> hand-rolled with our error tokens
//   (bg-red-50 / border-red-200 / text-text-error-primary), matching the
//   other session-ui ports; lucide CircleAlertIcon/XIcon -> Remixicon.
// - Their line-clamp + Tooltip full-text affordance -> the whole reason, wrapped,
//   plus a copy affordance (the backend already slices the reason; the banner
//   must not hide any more of it).
// - Their Retry -> Resend (`resend`): it sends the failed prompt again as a new
//   turn (POST /api/runs/:id/resend) and renders only when the caller passes it.

import type { EngineId } from "@useagent/agent-client/wire";
import { RiArrowDownSLine, RiCloseLine, RiErrorWarningLine, RiRestartLine, RiSwapLine } from "@remixicon/react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/base/buttons/button";
import { MessageCopyButton } from "@/components/session-ui/message-copy-button";

/** The Resend action for the failed run: the click, whether a resend is in
 *  flight, and why the last one was refused. */
export interface ThreadErrorResend {
  readonly onResend: () => void;
  readonly pending: boolean;
  readonly error: string | null;
}

/** One ready engine + model option offered when a run hits a usage limit. */
export interface FallbackEngineOption {
  readonly engine: EngineId;
  readonly engineLabel: string;
  readonly model: string;
  readonly modelLabel: string;
}

/** Continue-on-another-engine state for a failed run that hit a usage limit. */
export interface ThreadErrorContinueEngine {
  /** ISO-8601 reset timestamp reported by the provider, or null if unknown. */
  readonly resetAt: string | null;
  readonly options: readonly FallbackEngineOption[];
  readonly onContinue: (engine: EngineId, model: string) => void;
  readonly pending: boolean;
  readonly pendingLabel: string | null;
  readonly error: string | null;
}

/** Format a provider's ISO reset timestamp into a concise local-time notice
 *  (with a relative hint when within 24h). Returns null when absent or invalid. */
export function formatUsageLimitReset(
  resetAt: string | null | undefined,
  nowMs: number = Date.now(),
): string | null {
  if (!resetAt) return null;
  const parsed = Date.parse(resetAt);
  if (!Number.isFinite(parsed)) return null;
  const resetDate = new Date(parsed);
  const nowDate = new Date(nowMs);
  const sameDay =
    resetDate.getFullYear() === nowDate.getFullYear() &&
    resetDate.getMonth() === nowDate.getMonth() &&
    resetDate.getDate() === nowDate.getDate();
  const timeText = resetDate.toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
  });
  const absolute = sameDay
    ? timeText
    : `${resetDate.toLocaleDateString(undefined, { month: "short", day: "numeric" })}, ${timeText}`;
  const diffMs = parsed - nowMs;
  if (diffMs > 60_000 && diffMs < 24 * 3_600_000) {
    const totalMinutes = Math.ceil(diffMs / 60_000);
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    const relative =
      hours > 0 && minutes > 0
        ? `in ${hours}h ${minutes}m`
        : hours > 0
          ? `in ${hours}h`
          : `in ${minutes}m`;
    return `Resets at ${absolute} (${relative})`;
  }
  return `Resets at ${absolute}`;
}

export function getThreadErrorBannerKey(threadKey: string, error: string | null): string | null {
  return error === null ? null : `${threadKey}\u0000${error}`;
}

/** A deliberate user cancel is a neutral outcome, never an alarm. */
export function isUserStopSummary(error: string | null): boolean {
  return error !== null && /^stopped by user/i.test(error.trim());
}

/** The banner belongs to the thread's LATEST turn only. A failure an earlier
 *  turn already recovered from (the next turn completed) must not render under
 *  that newer, successful turn as if the new work had failed. */
export function latestTurnFailure<T extends { status: string; summary: string | null }>(
  turns: readonly T[],
): T | undefined {
  const newest = turns.at(-1);
  return newest?.status === "failed" && newest.summary ? newest : undefined;
}

export function shouldShowThreadErrorBanner(
  threadKey: string,
  error: string | null,
  isDismissed: boolean,
): boolean {
  if (isUserStopSummary(error)) return false;
  return getThreadErrorBannerKey(threadKey, error) !== null && !isDismissed;
}

// Session-scoped (module-level so it survives session-view remounts, e.g. route
// changes between threads). A dismissal is remembered per thread key plus
// message, so a different error message on the same thread still appears.
const sessionDismissedThreadErrorBannerKeys = new Set<string>();

export function dismissThreadErrorBannerForSession(bannerKey: string | null): void {
  if (bannerKey !== null) {
    sessionDismissedThreadErrorBannerKeys.add(bannerKey);
  }
}

export function isThreadErrorBannerDismissedForSession(bannerKey: string | null): boolean {
  return bannerKey !== null && sessionDismissedThreadErrorBannerKeys.has(bannerKey);
}

/**
 * Prominent dismissible banner for a thread whose latest run FAILED: error glyph
 * + "This run failed" + the run's real error summary (run.summary). Purely
 * presentational; the call site computes visibility (failed latest run + the
 * session-dismissal helpers above) from thread-store state it already has.
 */
export function ThreadErrorBanner({
  error,
  onDismiss,
  resend,
  continueEngine,
}: {
  /** The failed run's real error summary (run.summary); null renders nothing. */
  error: string | null;
  onDismiss?: () => void;
  /** Renders a Resend action; absent means no button. */
  resend?: ThreadErrorResend;
  /** Renders a usage-limit reset notice and "Continue on another engine" picker. */
  continueEngine?: ThreadErrorContinueEngine;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenuOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen]);

  if (!error) return null;
  const resetNotice = continueEngine ? formatUsageLimitReset(continueEngine.resetAt) : null;
  const actionError = continueEngine?.error ?? resend?.error ?? null;

  return (
    <div
      data-session-ui="thread-error-banner"
      role="alert"
      className="border-border-error-default/60 bg-background-secondary-default flex items-start gap-2.5 rounded-lg border px-3 py-2.5"
    >
      <RiErrorWarningLine className="text-text-error-primary mt-0.5 size-4 shrink-0" aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="text-body-2-regular text-text-secondary whitespace-pre-wrap break-words">
          <span className="text-body-2-medium text-text-error-primary">
            {continueEngine ? "Usage limit reached" : "Run failed"}
          </span>
          <span className="text-text-tertiary"> - </span>
          {error}
        </p>
        {continueEngine && (
          <p className="text-caption-1-regular text-text-tertiary mt-1 tabular-nums">
            {resetNotice ?? "Reset time was not reported by the provider."}
          </p>
        )}
        {continueEngine && continueEngine.options.length === 0 && (
          <p className="text-caption-1-regular text-text-tertiary mt-1">
            No other engines are currently available for this account.
          </p>
        )}
        {actionError && (
          <p className="text-caption-1-regular text-text-error-primary mt-1">{actionError}</p>
        )}
      </div>
      <MessageCopyButton text={error} label="Copy error" />
      {continueEngine && continueEngine.options.length > 0 && (
        <div ref={menuRef} className="relative shrink-0">
          <Button
            variant="secondary"
            size="xs"
            leadingIcon={RiSwapLine}
            trailingIcon={RiArrowDownSLine}
            className="shrink-0 rounded-full"
            disabled={continueEngine.pending}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen((open) => !open)}
          >
            {continueEngine.pending ? "Continuing..." : "Continue on another engine"}
          </Button>
          {menuOpen && !continueEngine.pending && (
            <div
              role="menu"
              aria-label="Continue on another engine"
              className="border-border-primary-default bg-background-primary-default absolute right-0 bottom-full z-50 mb-1.5 max-h-64 w-64 overflow-y-auto rounded-lg border p-1 shadow-md"
            >
              {continueEngine.options.map((option) => (
                <button
                  key={`${option.engine}:${option.model}`}
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    continueEngine.onContinue(option.engine, option.model);
                  }}
                  className="hover:bg-background-secondary-hover focus-visible:bg-background-secondary-hover flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left transition-colors focus-visible:outline-none"
                >
                  <span className="text-body-2-medium text-text-primary truncate">
                    {option.modelLabel}
                  </span>
                  <span className="text-caption-1-regular text-text-tertiary shrink-0">
                    {option.engineLabel}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      {resend && (
        <Button
          variant="secondary"
          size="xs"
          leadingIcon={RiRestartLine}
          className="shrink-0 rounded-full"
          disabled={resend.pending}
          onClick={resend.onResend}
        >
          {resend.pending ? "Resending" : "Resend"}
        </Button>
      )}
      {onDismiss && (
        <button
          type="button"
          aria-label="Dismiss error"
          onClick={onDismiss}
          className="text-text-tertiary hover:text-text-primary hover:bg-background-tertiary-hover flex size-6 shrink-0 items-center justify-center rounded-md transition-colors"
        >
          <RiCloseLine className="size-4" aria-hidden />
        </button>
      )}
    </div>
  );
}
