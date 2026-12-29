import { describe, expect, test } from "bun:test";
import type { ExecutionCapabilitySnapshot } from "@useagent/agent-harness/canonical";
import { parseMeasureTokensArgs } from "../../scripts/measure-tokens";
import { MEMORY_TURN_GUIDANCE_NO_TOOLS } from "../memory/memory-skill-text";
import {
  formatContextBaselineJson,
  formatContextBaselineMarkdown,
  measureContextBaseline,
} from "./context-baseline";
import {
  composeTurnPrompt,
  composeTurnPromptSections,
  turnPreambleHashes,
  type TurnPromptContext,
} from "./turn-prompt";
import { estimateTextTokens, measureTurnPrompt } from "./turn-prompt-metrics";

const EXECUTION: ExecutionCapabilitySnapshot = {
  version: 1,
  runtime: "sandbox",
  workspaceRoot: "/root/work",
  facilities: {
    files: { availability: "ready", access: { kind: "native" } },
    shell: { availability: "ready", access: { kind: "native" } },
    terminal: { availability: "ready", access: { kind: "native" } },
    tools: {
      availability: "ready",
      access: { kind: "useagent_gateway", discovery: "direct", operations: [] },
    },
    desktop: {
      availability: "on_demand",
      access: {
        kind: "useagent_gateway",
        discovery: "direct",
        operations: ["computer_screenshot", "computer_sequence"],
      },
    },
    browser: {
      availability: "on_demand",
      access: {
        kind: "useagent_gateway",
        discovery: "direct",
        operations: ["computer_screenshot", "computer_sequence"],
      },
    },
  },
};

const ENV = {
  FRONTEND_ORIGIN: "https://app.useagent.org",
  PRODUCT_CHILD_THREADS: "on",
};

const baseCtx = (over: Partial<TurnPromptContext> = {}): TurnPromptContext => ({
  prompt: "Fix the failing unit test.",
  bootstrapContext: "PRIOR_HISTORY\n",
  turnContext: "MEMORY_BLOCK\n",
  memoryEnabled: true,
  resourceContext: "<resource_access_snapshot>{}</resource_access_snapshot>\n\n",
  skillCatalogContext: "<skill_catalog>CATALOG</skill_catalog>\n\n",
  botContext: "<bot_delegation_policy>BOTS</bot_delegation_policy>\n",
  orgId: "org-1",
  origin: null,
  threadId: "thread-1",
  ...over,
});

function assertMatchesCompose(
  ctx: TurnPromptContext,
  resumed: boolean,
  env: Readonly<Record<string, string | undefined>> = ENV,
) {
  const text = composeTurnPrompt(ctx, resumed, EXECUTION, env);
  const composed = composeTurnPromptSections(ctx, resumed, EXECUTION, env);
  expect(composed.sections.map((s) => s.text).join("")).toBe(text);

  const measured = measureTurnPrompt(ctx, resumed, EXECUTION, env);
  expect(measured.resumed).toBe(resumed);
  expect(measured.totalChars).toBe(text.length);
  expect(measured.totalUtf8Bytes).toBe(Buffer.byteLength(text, "utf8"));
  expect(measured.sections.reduce((sum, s) => sum + s.chars, 0)).toBe(text.length);
  expect(measured.sections.reduce((sum, s) => sum + s.utf8Bytes, 0)).toBe(
    Buffer.byteLength(text, "utf8"),
  );
  expect(measured.overheadChars).toBe(text.length - ctx.prompt.length);
  return measured;
}

describe("estimateTextTokens", () => {
  test("estimates from UTF-8 byte length divided by 4, rounded up", () => {
    expect(estimateTextTokens("")).toBe(0);
    expect(estimateTextTokens("abcd")).toBe(1);
    expect(estimateTextTokens("abcde")).toBe(2);
    // "你好世界" is 4 UTF-16 code units but 12 UTF-8 bytes -> 3 estimated tokens.
    expect(estimateTextTokens("你好世界")).toBe(3);
  });
});

describe("measureTurnPrompt", () => {
  test("matches composeTurnPrompt byte-for-byte on fresh and resumed turns", () => {
    const fresh = assertMatchesCompose(baseCtx(), false);
    expect(fresh.commandVerbatim).toBe(false);
    expect(fresh.sections.map((s) => s.name)).toEqual([
      "operatingRules",
      "memoryRules",
      "bootstrapContext",
      "executionCapabilities",
      "workflowRouting",
      "delegationRouting",
      "servedPorts",
      "skillDiscovery",
      "bots",
      "skillCatalog",
      "resourceContext",
      "turnContext",
      "userRequest",
    ]);

    const ctx = baseCtx();
    const held = turnPreambleHashes(ctx, EXECUTION, ENV);
    const unchanged = assertMatchesCompose({ ...ctx, priorPreamble: held }, true);
    expect(unchanged.sections.map((s) => s.name)).toEqual([
      "resourceContext",
      "turnContext",
      "userRequest",
    ]);

    const catalogChanged = assertMatchesCompose(
      { ...ctx, skillCatalogContext: "<skill_catalog>NEW</skill_catalog>\n\n", priorPreamble: held },
      true,
    );
    expect(catalogChanged.sections.map((s) => s.name)).toEqual([
      "skillCatalog",
      "resourceContext",
      "turnContext",
      "userRequest",
    ]);

    const botsChanged = assertMatchesCompose(
      { ...ctx, botContext: "<bot_delegation_policy>NEW</bot_delegation_policy>\n", priorPreamble: held },
      true,
    );
    expect(botsChanged.sections.map((s) => s.name)).toEqual([
      "bots",
      "resourceContext",
      "turnContext",
      "userRequest",
    ]);
  });

  test("handles pinned skills, validated commands, and no-tools memory guidance", () => {
    const pinned = assertMatchesCompose(baseCtx({ skillContext: "<pinned_skill>SKILL</pinned_skill>\n" }), false);
    expect(pinned.sections.map((s) => s.name)).toContain("skillContext");
    expect(pinned.sections.map((s) => s.name)).not.toContain("skillDiscovery");
    expect(pinned.sections.map((s) => s.name)).not.toContain("skillCatalog");

    const command = assertMatchesCompose(baseCtx({ prompt: "/compact", commandName: "compact" }), true);
    expect(command.commandVerbatim).toBe(true);
    expect(command.overheadChars).toBe(0);
    expect(command.overheadShare).toBe(0);
    expect(command.sections.map((s) => s.name)).toEqual(["userRequest"]);

    const noTools: ExecutionCapabilitySnapshot = {
      ...EXECUTION,
      facilities: {
        ...EXECUTION.facilities,
        tools: { availability: "unsupported", access: { kind: "none" }, reasonCode: "disabled" },
      },
    };
    const measured = measureTurnPrompt(baseCtx({ memoryEnabled: true }), false, noTools, ENV);
    expect(measured.sections.find((s) => s.name === "memoryRules")?.chars).toBe(
      MEMORY_TURN_GUIDANCE_NO_TOOLS.length,
    );
  });

  test("tracks leftRunningRules and matches composeTurnPrompt across priorPreamble states", () => {
    const withEngine = baseCtx({ engine: "claude" });
    const fresh = assertMatchesCompose(withEngine, false);
    expect(fresh.sections.map((s) => s.name)).toContain("leftRunningRules");

    const heldWithoutEngine = turnPreambleHashes(baseCtx(), EXECUTION, ENV);
    const resumedWithoutEngine = assertMatchesCompose(
      { ...withEngine, priorPreamble: heldWithoutEngine },
      true,
    );
    expect(resumedWithoutEngine.sections.map((s) => s.name)).toContain("leftRunningRules");

    const heldWithEngine = turnPreambleHashes(withEngine, EXECUTION, ENV);
    const unchanged = assertMatchesCompose(
      { ...withEngine, priorPreamble: heldWithEngine },
      true,
    );
    expect(unchanged.sections.map((s) => s.name)).not.toContain("leftRunningRules");
  });
});

describe("measureContextBaseline", () => {
  test("is deterministic, covers all 7 canonical scenarios, and reports compact tool savings", () => {
    const first = measureContextBaseline();
    const second = measureContextBaseline();
    expect(first).toEqual(second);
    expect(first.scenarios.map((s) => s.name)).toEqual([
      "fresh-minimal",
      "fresh-typical",
      "fresh-heavy",
      "resumed-typical-unchanged",
      "resumed-typical-catalog-changed",
      "resumed-short-ack",
      "resumed-bot-delegated",
    ]);

    expect(first.gatewayTools.compact.toolCount).toBeLessThan(first.gatewayTools.direct.toolCount);
    expect(first.gatewayTools.compact.estimatedTokens).toBeLessThan(
      first.gatewayTools.direct.estimatedTokens,
    );
    expect(first.gatewayTools.compactSavings.utf8BytesSaved).toBeGreaterThan(0);

    const shortAck = first.scenarios.find((s) => s.name === "resumed-short-ack")!;
    expect(shortAck.measurement.sections.map((s) => s.name)).toContain("resourceContext");
    expect(shortAck.measurement.sections.map((s) => s.name)).toContain("skillCatalog");

    const delegated = first.scenarios.find((s) => s.name === "resumed-bot-delegated")!;
    expect(delegated.measurement.sections.map((s) => s.name)).not.toContain("delegationRouting");
    expect(delegated.measurement.sections.map((s) => s.name)).not.toContain("bots");

    const heavy = first.scenarios.find((s) => s.name === "fresh-heavy")!;
    expect(heavy.measurement.sections.find((s) => s.name === "bootstrapContext")?.chars).toBeGreaterThan(500);
  });

  test("renders Markdown and JSON reports without em dashes", () => {
    const baseline = measureContextBaseline();
    const markdown = formatContextBaselineMarkdown(baseline);
    expect(markdown).toContain("# Context Injection Baseline");
    expect(markdown).toContain("## Prompt & Context Injection Scenarios");
    expect(markdown).toContain("## Gateway Tool Schemas");
    expect(markdown).not.toContain("\u2014");

    const jsonText = formatContextBaselineJson(baseline);
    expect(JSON.parse(jsonText)).toEqual(baseline);
    expect(jsonText).not.toContain("\u2014");
  });
});

describe("parseMeasureTokensArgs", () => {
  test("parses supported flags and rejects unknown options", () => {
    expect(parseMeasureTokensArgs([])).toEqual({ help: false, json: false });
    expect(parseMeasureTokensArgs(["--json"])).toEqual({ help: false, json: true });
    expect(parseMeasureTokensArgs(["-h"])).toEqual({ help: true, json: false });
    expect(parseMeasureTokensArgs(["--help", "--json"])).toEqual({ help: true, json: true });
    expect(() => parseMeasureTokensArgs(["--unknown"])).toThrow("unknown option: --unknown");
  });
});
