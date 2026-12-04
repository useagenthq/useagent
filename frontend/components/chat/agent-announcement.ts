// #350: picks what a screen reader should hear - a run starting, a reply
// finishing, a user stop, or a new approval/question. Pure so we can unit-test
// it without a DOM. A run in progress is said here once: the running footer's
// live region arrives already filled, which screen readers skip, so the footer
// only speaks its later step changes. Real failures are left out on purpose:
// the error banner already announces those.

/** completed = "replied", a user cancel = "stopped". A real failure is left to
 *  the error banner, so it isn't here. */
export type TurnOutcome = "replied" | "stopped";

export interface AgentActivity {
  readonly running: boolean;
  /** Newest settled turn's outcome, or null while running or on a real failure. */
  readonly outcome: TurnOutcome | null;
  /** The newest turn's run id: two replies in a row are two events. */
  readonly turnId: string | null;
  /** Waiting native approval / question ids, null when none waits. */
  readonly approvalId: string | null;
  readonly questionId: string | null;
  /** Gateway (tool) approvals currently waiting, null until that lane first loads. */
  readonly pendingApprovalIds: readonly string[] | null;
}

const MESSAGES = {
  working: "The agent is working.",
  replied: "The agent replied.",
  stopped: "The agent stopped.",
  approval: "The agent needs your approval.",
  question: "The agent has a question.",
} as const;

/** A request id that wasn't there before - so we don't re-announce one that's
 *  just sitting there or getting resolved. */
function appeared(prevId: string | null, nextId: string | null): boolean {
  return nextId !== null && nextId !== prevId;
}

/** The first loaded list is that lane's baseline, like the first snapshot. */
function gatewayAppeared(prev: readonly string[] | null, next: readonly string[] | null): boolean {
  if (prev === null || next === null) return false;
  const before = new Set(prev);
  return next.some((id) => !before.has(id));
}

/**
 * What to announce going from `prev` to `next`, or null if nothing's new. First
 * snapshot (prev === null) only says a run in progress, so opening an old
 * thread doesn't replay its last event while a new thread's first run is still
 * heard. Something the user has to act on wins over a settled turn or a start.
 */
export function agentAnnouncement(prev: AgentActivity | null, next: AgentActivity): string | null {
  if (!prev) return next.running ? MESSAGES.working : null;

  // Waiting on the user comes first - that's what's blocking them now.
  if (
    appeared(prev.approvalId, next.approvalId) ||
    gatewayAppeared(prev.pendingApprovalIds, next.pendingApprovalIds)
  ) {
    return MESSAGES.approval;
  }
  if (appeared(prev.questionId, next.questionId)) {
    return MESSAGES.question;
  }

  // Turn just settled, even when no running snapshot came between two turns.
  if (next.outcome !== null && (next.outcome !== prev.outcome || next.turnId !== prev.turnId)) {
    return MESSAGES[next.outcome];
  }

  if (next.running && !prev.running) return MESSAGES.working;

  return null;
}
