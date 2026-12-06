const STARTUP_BUDGET_MS = 1_500;

export interface StartupTimestamps {
  launchStartedAt: number;
  firstWindowAt: number;
  signInReadyAt: number;
}

export interface StartupTimingRecord {
  firstWindowMs: number;
  usableWindowMs: number;
  pollIntervalMs: number;
  budgetMs: number;
  withinBudget: boolean;
}

export interface StartupTiming {
  record: StartupTimingRecord;
  summary: string;
}

export function startupTiming(timestamps: StartupTimestamps, pollIntervalMs: number): StartupTiming {
  const { launchStartedAt, firstWindowAt, signInReadyAt } = timestamps;
  if (![launchStartedAt, firstWindowAt, signInReadyAt].every(Number.isFinite)) {
    throw new Error("Startup timestamps must be finite numbers.");
  }
  if (firstWindowAt < launchStartedAt) {
    throw new Error("The first window timestamp must not be before the launch start timestamp.");
  }
  if (signInReadyAt < firstWindowAt) {
    throw new Error("The sign-in ready timestamp must not be before the first window timestamp.");
  }

  const firstWindowMs = Math.round(firstWindowAt - launchStartedAt);
  const usableWindowMs = Math.round(signInReadyAt - launchStartedAt);
  // The target is "under 1.5 s", so compare the unrounded duration strictly.
  const withinBudget = signInReadyAt - launchStartedAt < STARTUP_BUDGET_MS;
  const record: StartupTimingRecord = {
    firstWindowMs,
    usableWindowMs,
    pollIntervalMs,
    budgetMs: STARTUP_BUDGET_MS,
    withinBudget,
  };
  const budgetResult = record.withinBudget ? "within" : "over";
  return {
    record,
    summary: `Desktop startup opened its first window in ${record.firstWindowMs} ms and reached a usable sign-in screen in ${record.usableWindowMs} ms, ${budgetResult} the ${record.budgetMs} ms budget.`,
  };
}
