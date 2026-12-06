import { describe, expect, test } from "bun:test";
import { startupTiming } from "./startup-timing";

describe("startupTiming", () => {
  test("reports startup within the budget", () => {
    expect(startupTiming({ launchStartedAt: 100, firstWindowAt: 500, signInReadyAt: 1_300 }, 20)).toEqual({
      record: {
        firstWindowMs: 400,
        usableWindowMs: 1_200,
        pollIntervalMs: 20,
        budgetMs: 1_500,
        withinBudget: true,
      },
      summary: "Desktop startup opened its first window in 400 ms and reached a usable sign-in screen in 1200 ms, within the 1500 ms budget.",
    });
  });

  test("reports startup over the budget", () => {
    expect(startupTiming({ launchStartedAt: 200, firstWindowAt: 800, signInReadyAt: 1_701 }, 20)).toEqual({
      record: {
        firstWindowMs: 600,
        usableWindowMs: 1_501,
        pollIntervalMs: 20,
        budgetMs: 1_500,
        withinBudget: false,
      },
      summary: "Desktop startup opened its first window in 600 ms and reached a usable sign-in screen in 1501 ms, over the 1500 ms budget.",
    });
  });

  test("treats startup exactly at the budget as over budget", () => {
    expect(startupTiming({ launchStartedAt: 50, firstWindowAt: 350, signInReadyAt: 1_550 }, 20)).toEqual({
      record: {
        firstWindowMs: 300,
        usableWindowMs: 1_500,
        pollIntervalMs: 20,
        budgetMs: 1_500,
        withinBudget: false,
      },
      summary: "Desktop startup opened its first window in 300 ms and reached a usable sign-in screen in 1500 ms, over the 1500 ms budget.",
    });
  });

  test("rounds fractional performance timestamps", () => {
    expect(startupTiming({ launchStartedAt: 100.1, firstWindowAt: 500.6, signInReadyAt: 1_300.8 }, 20)).toEqual({
      record: {
        firstWindowMs: 401,
        usableWindowMs: 1_201,
        pollIntervalMs: 20,
        budgetMs: 1_500,
        withinBudget: true,
      },
      summary: "Desktop startup opened its first window in 401 ms and reached a usable sign-in screen in 1201 ms, within the 1500 ms budget.",
    });
  });

  test("judges the budget before rounding", () => {
    expect(startupTiming({ launchStartedAt: 0, firstWindowAt: 400, signInReadyAt: 1_500.2 }, 20)).toEqual({
      record: {
        firstWindowMs: 400,
        usableWindowMs: 1_500,
        pollIntervalMs: 20,
        budgetMs: 1_500,
        withinBudget: false,
      },
      summary: "Desktop startup opened its first window in 400 ms and reached a usable sign-in screen in 1500 ms, over the 1500 ms budget.",
    });
    expect(startupTiming({ launchStartedAt: 0, firstWindowAt: 400, signInReadyAt: 1_499.6 }, 20).record).toEqual({
      firstWindowMs: 400,
      usableWindowMs: 1_500,
      pollIntervalMs: 20,
      budgetMs: 1_500,
      withinBudget: true,
    });
  });

  test("rejects a non-finite timestamp", () => {
    expect(() => startupTiming({ launchStartedAt: 0, firstWindowAt: Number.NaN, signInReadyAt: 1_000 }, 20)).toThrow(
      "Startup timestamps must be finite numbers.",
    );
  });

  test("rejects a first window timestamp before launch", () => {
    expect(() => startupTiming({ launchStartedAt: 500, firstWindowAt: 499, signInReadyAt: 1_000 }, 20)).toThrow(
      "The first window timestamp must not be before the launch start timestamp.",
    );
  });

  test("rejects a sign-in ready timestamp before the first window", () => {
    expect(() => startupTiming({ launchStartedAt: 100, firstWindowAt: 500, signInReadyAt: 499 }, 20)).toThrow(
      "The sign-in ready timestamp must not be before the first window timestamp.",
    );
  });
});
