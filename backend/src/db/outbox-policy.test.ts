import { describe, expect, test } from "bun:test";
import { backoffAt, backoffDelayMs } from "./outbox-policy";

describe("outbox backoff policy", () => {
  test("starts at the base, doubles by attempt, and stays capped", () => {
    const policy = { baseMs: 5_000, maxMs: 60_000 };
    expect(Array.from({ length: 7 }, (_, attempt) => backoffDelayMs(policy, attempt))).toEqual([
      5_000, 10_000, 20_000, 40_000, 60_000, 60_000, 60_000,
    ]);
    expect(backoffAt(policy, 1_000, 3).getTime()).toBe(41_000);
  });

  test("the first delay does not exceed the cap when the base is larger", () => {
    const policy = { baseMs: 90_000, maxMs: 60_000 };
    expect(backoffDelayMs(policy, 0)).toBe(60_000);
    expect(backoffAt(policy, 1_000, 0).getTime()).toBe(61_000);
  });

  test("large attempts cap without returning infinity", () => {
    expect(backoffDelayMs({ baseMs: 5_000, maxMs: 60_000 }, Number.MAX_VALUE)).toBe(60_000);
  });
});
