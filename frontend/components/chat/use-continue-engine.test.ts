import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { taskSounds } from "@/lib/task-sounds-player";
import { fallbackEngineOptions, requestContinueOnEngine, shouldOfferResend } from "@/components/chat/use-continue-engine";
import { formatUsageLimitReset } from "@/components/session-ui/thread-error-banner";

const originalFetch = globalThis.fetch;
const originalTaskSoundMoment = taskSounds.moment;
const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
let respond: () => Promise<Response>;

beforeEach(() => {
  Object.defineProperty(globalThis, "window", { configurable: true, value: {} });
  taskSounds.moment = async () => {};
  globalThis.fetch = (async () => respond()) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  taskSounds.moment = originalTaskSoundMoment;
  if (windowDescriptor) Object.defineProperty(globalThis, "window", windowDescriptor);
  else Reflect.deleteProperty(globalThis, "window");
});

describe("fallbackEngineOptions", () => {
  const baseConfig = {
    engines: ["opencode", "claude", "codex", "pi"] as const,
    models: {
      opencode: ["anthropic/claude-sonnet-4-5", "openai/gpt-5"],
      claude: ["claude-sonnet-4-5", "claude-opus-4-1"],
      codex: ["gpt-5-codex"],
      pi: ["pi-default"],
    },
    readiness: {
      opencode: { ready: true, reason: "enabled" as const },
      claude: { ready: true, reason: "enabled" as const },
      codex: { ready: false, reason: "provider_unhealthy" as const },
      pi: { ready: true, reason: "enabled" as const },
    },
    localLoginOffered: [],
    loaded: true,
    readinessKnown: true,
  };

  test("excludes the limited engine and unready engines, listing ready engine/model pairs", () => {
    const options = fallbackEngineOptions("opencode", baseConfig);
    expect(options.map((o) => `${o.engine}:${o.model}`)).toEqual([
      "claude:claude-sonnet-4-5",
      "claude:claude-opus-4-1",
      "pi:pi-default",
    ]);
  });

  test("includes engines ready via local machine login", () => {
    const options = fallbackEngineOptions("opencode", {
      ...baseConfig,
      localLoginOffered: ["codex"],
    });
    expect(options.some((o) => o.engine === "codex" && o.model === "gpt-5-codex")).toBe(true);
  });

  test("returns empty list before config has loaded", () => {
    const options = fallbackEngineOptions("opencode", {
      ...baseConfig,
      loaded: false,
      readinessKnown: false,
    });
    expect(options).toEqual([]);
  });
});

describe("requestContinueOnEngine", () => {
  test("notifies the composer of the selected engine and model only after acceptance", async () => {
    respond = async () => Response.json({ id: "run-2" }, { status: 201 });
    const selected: Array<[string, string]> = [];

    expect(
      await requestContinueOnEngine("run-1", "claude", "claude-sonnet-4-5", (engine, model) => {
        selected.push([engine, model]);
      }),
    ).toBeNull();
    expect(selected).toEqual([["claude", "claude-sonnet-4-5"]]);

    respond = async () =>
      Response.json({ error: "continue_not_allowed", reason: "The run cannot be continued." }, { status: 409 });
    expect(
      await requestContinueOnEngine("run-1", "pi", "pi-default", (engine, model) => {
        selected.push([engine, model]);
      }),
    ).toBe("The run cannot be continued.");
    expect(selected).toEqual([["claude", "claude-sonnet-4-5"]]);
  });
});

describe("shouldOfferResend", () => {
  test("keeps Resend for ordinary failures and usage limits without alternatives", () => {
    expect(shouldOfferResend(undefined)).toBe(true);
    expect(shouldOfferResend({ options: [] })).toBe(true);
  });

  test("uses the engine switch instead of Resend when alternatives exist", () => {
    expect(shouldOfferResend({ options: [{ engine: "claude", engineLabel: "Claude Code", model: "sonnet", modelLabel: "Sonnet" }] })).toBe(false);
  });
});

describe("formatUsageLimitReset", () => {
  test("formats a future ISO reset timestamp with relative time and no em dashes", () => {
    const now = Date.UTC(2026, 11, 8, 10, 0, 0);
    const resetAt = new Date(now + 90 * 60_000).toISOString();
    const formatted = formatUsageLimitReset(resetAt, now);
    expect(formatted).not.toBeNull();
    expect(formatted!).toContain("Resets at ");
    expect(formatted!).toContain("(in 1h 30m)");
    expect(formatted!).not.toContain("—");
  });

  test("returns null when resetAt is missing or invalid", () => {
    expect(formatUsageLimitReset(null)).toBeNull();
    expect(formatUsageLimitReset(undefined)).toBeNull();
    expect(formatUsageLimitReset("not-a-date")).toBeNull();
  });
});
