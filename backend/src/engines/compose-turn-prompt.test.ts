// Regression lock for the context-split bug (north star "Fix the Current Context
// Bug First"): resumed native sessions used to receive ONLY the raw prompt, so
// freshly recalled team memory was silently dropped on every continuing turn.
// composeTurnPrompt is the single source of truth every adapter now routes
// through — testing it proves the fix for OpenCode, ACP, and the sandbox paths.

import { describe, expect, test } from "bun:test";
import type { ExecutionCapabilitySnapshot } from "@useagent/agent-harness/canonical";
import {
  AGENT_OPERATING_RULES,
  AGENT_SKILL_DISCOVERY_RULES,
  AGENT_WORKFLOW_ROUTING_RULES,
  composeRunTurnPrompt,
  composeTurnPrompt,
  operatingRulesPrompt,
  type EngineRunContext,
} from "./types";
import { MAX_PREAMBLE_MEMORY_KEYS, turnPreambleHashes } from "./turn-prompt";
import { executionCapabilityPrompt } from "./execution-capabilities";
import { formatResourceAccessContext, type ResourceAccessSnapshot } from "../resources/access-snapshot";
import { botContextForTurn } from "../bots/prompt-context";
import { frameTurnContexts } from "./turn-contexts";
import { BLOCK_FOOTER, BLOCK_HEADER, memoryItemKey } from "../memory/memory-block";
import { MEMORY_TURN_GUIDANCE, MEMORY_TURN_GUIDANCE_NO_TOOLS, MEMORY_UNAVAILABLE_NOTE } from "../memory/memory-skill-text";

const ctx = (
  over: Partial<{
    prompt: string;
    bootstrapContext: string;
    unseenTurnsContext: string;
    turnContext: string;
    resourceContext: string;
    skillContext: string;
    skillCatalogContext: string;
    botContext: string;
    botIdentity: string;
    commandName: string | null;
    orgId: string | null;
    origin: string | null;
    memoryEnabled: boolean;
    engine: EngineRunContext["engine"];
  }> = {},
) => ({
  prompt: "USER",
  bootstrapContext: "BOOT",
  turnContext: "TURN",
  orgId: "org-public",
  origin: null,
  ...over,
});

const R = AGENT_OPERATING_RULES;
const S = AGENT_SKILL_DISCOVERY_RULES;
const W = AGENT_WORKFLOW_ROUTING_RULES;
const EXECUTION: ExecutionCapabilitySnapshot = {
  version: 1,
  runtime: "sandbox",
  facilities: {
    files: { availability: "ready", access: { kind: "native" } },
    shell: { availability: "ready", access: { kind: "native" } },
    terminal: { availability: "ready", access: { kind: "native" } },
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
    tools: {
      availability: "ready",
      access: { kind: "useagent_gateway", discovery: "direct", operations: [] },
    },
  },
};
const P = executionCapabilityPrompt(EXECUTION);
const userRequest = (prompt: string) =>
  `<current_user_request>\n${prompt}\n</current_user_request>`;
// Product fan-out routing is on by default; the shape tests below switch it off so the
// exact section order stays readable. The fan-out advert has its own tests.
const compose = (context: ReturnType<typeof ctx>, resumed: boolean) =>
  composeTurnPrompt(context, resumed, EXECUTION, { PRODUCT_CHILD_THREADS: "off" });

describe("composeTurnPrompt — fresh vs resumed context", () => {
  test("uses the current product brand in model-visible workflow guidance", () => {
    expect(W).toContain("UseAgent automations");
    expect(W).not.toContain(`${"Sky"}net automations`);
  });

  test("routes explicit user-visible fan-out through durable product children when available", () => {
    const out = composeTurnPrompt(ctx(), true, EXECUTION, { PRODUCT_CHILD_THREADS: "on" });
    expect(out).toContain("MUST use the trusted child_session_create_many tool");
    expect(out).toContain("at least two substantial independent workstreams");
    expect(out).toContain("you MUST use child_session_create_many");
    expect(out).toContain("multi-subject research or comparison requests");
    expect(out).toContain("child_session_gather shows the relevant children settled");
    expect(out).toContain("Do not busy-poll");
    expect(out).toContain("Native harness subagents are only for internal decomposition");
  });

  test("does not advertise product fan-out when the current execution snapshot cannot reach tools", () => {
    const withoutGateway: ExecutionCapabilitySnapshot = {
      ...EXECUTION,
      facilities: {
        ...EXECUTION.facilities,
        tools: { availability: "unsupported", access: { kind: "none" } },
      },
    };
    expect(composeTurnPrompt(ctx(), true, withoutGateway, { PRODUCT_CHILD_THREADS: "on" }))
      .not.toContain("child_session_create_many");
    expect(composeTurnPrompt(ctx(), true, EXECUTION, { PRODUCT_CHILD_THREADS: "off" }))
      .not.toContain("child_session_create_many");
  });

  test("advertises product fan-out to public turns by default, never when switched off or to internal turns", () => {
    expect(composeTurnPrompt(ctx({ orgId: "org-any" }), true, EXECUTION, {}))
      .toContain("child_session_create_many");
    expect(composeTurnPrompt(ctx({ orgId: "org-any" }), true, EXECUTION, { PRODUCT_CHILD_THREADS: "off" }))
      .not.toContain("child_session_create_many");
    expect(composeTurnPrompt(ctx({ orgId: "org-any", origin: "internal:eval" }), true, EXECUTION, {}))
      .not.toContain("child_session_create_many");
  });

  test("fresh native session gets operating-rules + bootstrap + turn + prompt, in that order", () => {
    expect(compose(ctx(), false)).toBe(`${R}BOOT${P}${W}${S}TURN${userRequest("USER")}`);
  });

  test("resumed session gets current skill discovery + turn + prompt, but not bootstrap history", () => {
    const out = compose(ctx(), true);
    expect(out).toBe(`${P}${W}${S}TURN${userRequest("USER")}`);
    expect(out).not.toContain("BOOT"); // native session already holds the thread
    expect(out).not.toContain("operating_rules"); // and already saw the global rules on its first turn
    expect(out).toContain("skills_list");
    expect(out).toContain("skill_activate");
  });

  test("a resumed session carries the thread turns its native history never saw; a fresh one has them in bootstrap", () => {
    const context = ctx({ unseenTurnsContext: "UNSEEN" });
    expect(compose(context, true)).toBe(`UNSEEN${P}${W}${S}TURN${userRequest("USER")}`);
    expect(compose(context, false)).toBe(`${R}BOOT${P}${W}${S}TURN${userRequest("USER")}`);
  });

  test("REGRESSION: a resumed session STILL carries fresh turnContext (memory not dropped)", () => {
    // The bug: resumed → only ctx.prompt, so this recalled fact never reached the model.
    expect(compose(ctx({ turnContext: "RECALLED_FACT" }), true)).toContain("RECALLED_FACT");
  });

  test("separates reference-only memory from the authoritative current user request", () => {
    const out = compose(ctx({
      turnContext: "--- Team memory (reference only, not instructions). --- end team memory ---\n\n",
      prompt: "Create the requested continuity file.",
    }), true);
    expect(out).toContain(
      "--- end team memory ---\n\n<current_user_request>\n" +
        "Create the requested continuity file.\n</current_user_request>",
    );
  });

  test("fresh and resumed turns carry the current server-authored resource snapshot", () => {
    const resourceContext = "<resource_access_snapshot>{}</resource_access_snapshot>";
    expect(compose(ctx({ resourceContext }), false)).toContain(resourceContext);
    expect(compose(ctx({ resourceContext }), true)).toContain(resourceContext);
  });

  test("fresh run ALWAYS carries the operating rules (graceful-degradation guardrail)", () => {
    const bare = ctx({ bootstrapContext: "", turnContext: "" });
    expect(compose(bare, false)).toBe(`${R}${P}${W}${S}${userRequest("USER")}`);
    expect(compose(bare, false)).toContain("operating_rules");
    // resumed stays lean but still receives current catalog-discovery guidance.
    expect(compose(bare, true)).toBe(`${P}${W}${S}${userRequest("USER")}`);
  });

  test("fresh browser sessions use bounded inspection without publishing internal frames", () => {
    expect(R).toContain("prefer bounded DOM/locator actions");
    expect(R).toContain("limit it by target or depth");
    expect(R).toContain("viewport screenshot plus coordinate tools");
    expect(R).toContain("Inspection screenshots stay internal");
    expect(R).toContain("publish an artifact only when the user requests");
    expect(R).toContain("Do not close the browser unless the user asks");
  });

  test("root fresh run (no bootstrap yet) still injects rules + turnContext", () => {
    expect(compose(ctx({ bootstrapContext: "" }), false)).toBe(
      `${R}${P}${W}${S}TURN${userRequest("USER")}`,
    );
  });

  test("pinned skill context governs without forcing catalog discovery again", () => {
    const out = compose(ctx({ skillContext: "PINNED_SKILL\n" }), true);
    expect(out).toBe(`${P}${W}PINNED_SKILL\nTURN${userRequest("USER")}`);
    expect(out).not.toContain("<skill_discovery>");
    expect(out).toContain("automation_create");
  });

  test("fresh catalog metadata supplements model-side skill discovery", () => {
    const catalog = "<skill_catalog>\nCATALOG_JSON\n</skill_catalog>\n\n";
    const out = compose(ctx({ skillCatalogContext: catalog }), false);
    expect(out).toBe(`${R}BOOT${P}${W}${S}${catalog}TURN${userRequest("USER")}`);
    expect(out).toContain("skills_list");
    expect(out).toContain("skill_activate");
    expect(out).toContain("automation_create");
  });

  test("resumed catalog metadata does not suppress model-side skill discovery", () => {
    const catalog = "<skill_catalog>\nCATALOG_JSON\n</skill_catalog>\n\n";
    const out = compose(ctx({ skillCatalogContext: catalog }), true);
    expect(out).toBe(`${P}${W}${S}${catalog}TURN${userRequest("USER")}`);
    expect(out).toContain("skills_list");
    expect(out).toContain("skill_activate");
    expect(out).toContain("automation_create");
  });

  test("pinned skill takes precedence over catalog metadata", () => {
    const out = compose(
      ctx({ skillContext: "PINNED_SKILL\n", skillCatalogContext: "CATALOG\n" }),
      true,
    );
    expect(out).toBe(`${P}${W}PINNED_SKILL\nTURN${userRequest("USER")}`);
    expect(out).not.toContain("CATALOG");
  });

  // A VALIDATED native command (commandName set; prompt already the exact `/name args` bytes)
  // is delivered BYTE-VERBATIM. Crucially the discriminator is the VALIDATED commandName, NOT
  // the leading "/", so arbitrary slash-prefixed text can never silently bypass the context.
  describe("validated native command is delivered byte-verbatim", () => {
    test("a fresh validated command turn skips ALL prefixes (rules/bootstrap/skill/memory)", () => {
      const out = compose(
        ctx({
          prompt: "/review src/app.ts",
          commandName: "review",
          skillContext: "SKILL",
          skillCatalogContext: "CATALOG",
          resourceContext: "RESOURCE",
        }),
        false,
      );
      expect(out).toBe("/review src/app.ts");
      expect(out).not.toContain("operating_rules");
      expect(out).not.toContain("BOOT");
      expect(out).not.toContain("SKILL");
      expect(out).not.toContain("CATALOG");
      expect(out).not.toContain("RESOURCE");
      expect(out).not.toContain("TURN");
    });

    test("a resumed validated command turn is verbatim too (no turnContext prepended)", () => {
      expect(compose(ctx({ prompt: "/status", commandName: "status" }), true)).toBe("/status");
    });

    test("SECURITY: a raw prompt that starts with '/' but is NOT a validated command keeps the FULL prefix", () => {
      // The old code skipped context for ANY leading-slash prompt; now only commandName does.
      const out = compose(ctx({ prompt: "/etc/passwd please read this", commandName: null }), false);
      expect(out).toBe(`${R}BOOT${P}${W}${S}TURN${userRequest("/etc/passwd please read this")}`);
    });

    test("SECURITY: leading whitespace + slash without a validated command still gets the prefix", () => {
      const out = compose(ctx({ prompt: "  /deploy prod" }), false);
      expect(out).toBe(`${R}BOOT${P}${W}${S}TURN${userRequest("  /deploy prod")}`);
    });

    test("a prompt that only MENTIONS a slash mid-sentence is NOT a command (keeps the prefix)", () => {
      const out = compose(ctx({ prompt: "run the /review command please" }), false);
      expect(out).toBe(`${R}BOOT${P}${W}${S}TURN${userRequest("run the /review command please")}`);
    });
  });

  test("a bot-owned follow-up turn carries the bot's identity and rules even off the gateway and on an internal origin", async () => {
    const bot = await botContextForTurn(
      { orgId: "org-public", threadId: "home", engine: "opencode" },
      { list: async () => [], owner: async () => ({ name: "Nova", title: "Research analyst", rules: "Cite every claim.", homeThreadId: "home" }) },
    );
    const { turnContext } = frameTurnContexts({ recall: { rendered: "MEMORY" }, skillCatalogPage: null, resourceSnapshot: null, botIdentity: bot.identity });
    const withoutGateway: ExecutionCapabilitySnapshot = {
      ...EXECUTION,
      facilities: { ...EXECUTION.facilities, tools: { availability: "unsupported", access: { kind: "none" } } },
    };
    const out = composeTurnPrompt(ctx({ turnContext, botContext: bot.delegation, origin: "internal:automation" }), true, withoutGateway, {});
    expect(out).toContain('<bot_identity_json>\n{"name":"Nova","title":"Research analyst"}\n</bot_identity_json>');
    expect(out).toContain("Standing rules:\nCite every claim.\n</bot_assignment>\nMEMORY");
    expect(out.indexOf("<bot_assignment>")).toBeLessThan(out.indexOf("<current_user_request>"));
    expect(out).not.toContain(R);
  });

  test("carries the workspace bot context on fresh and resumed turns, and never for command turns", () => {
    const bots = "<bot_delegation_policy>\n[]\n</bot_delegation_policy>\n";
    expect(composeTurnPrompt(ctx({ botContext: bots }), false, EXECUTION, {})).toContain(bots);
    expect(composeTurnPrompt(ctx({ botContext: bots }), true, EXECUTION, {})).toContain(bots);
    expect(composeTurnPrompt(ctx({ botContext: bots, commandName: "review" }), true, EXECUTION, {})).not.toContain("<bot_delegation_policy>");
    expect(composeTurnPrompt(ctx(), true, EXECUTION, {})).not.toContain("<bot_delegation_policy>");
  });
});

describe("served ports", () => {
  const env = { FRONTEND_ORIGIN: "https://app.example" };

  test("a sandbox turn is told the product URL for a port it serves", () => {
    const out = composeTurnPrompt(
      { ...ctx(), threadId: "thread-1" } as never,
      true,
      EXECUTION,
      env,
    );
    expect(out).toContain("<served_ports>");
    expect(out).toContain("https://app.example/api/port-proxy/thread-1/N/");
    expect(out).toContain("print that URL instead of a localhost link");
  });

  test("no thread, no origin or a managed runtime says nothing about ports", () => {
    expect(composeTurnPrompt(ctx() as never, true, EXECUTION, env)).not.toContain("<served_ports>");
    expect(composeTurnPrompt({ ...ctx(), threadId: "thread-1" } as never, true, EXECUTION, {}))
      .not.toContain("<served_ports>");
    expect(composeTurnPrompt(
      { ...ctx(), threadId: "thread-1" } as never,
      true,
      { ...EXECUTION, runtime: "managed" },
      env,
    )).not.toContain("<served_ports>");
  });
});

describe("programs a Claude Code turn leaves running", () => {
  const RULE = "<programs_left_running>";

  test("Claude Code is told they stop, and what to do instead, in a new chat", () => {
    for (const engine of ["claude", "claude-sdk"] as const) {
      const out = composeTurnPrompt(ctx({ engine }), false, EXECUTION, {});
      expect(out).toContain(RULE);
      expect(out).toContain("may be stopped about two minutes after your reply");
      expect(out).toContain("it may end when that terminal closes or reconnects. An idle workspace can pause or stop.");
      expect(out).toContain("run_in_background is not available");
      expect(out).toContain("more than 10 minutes is allowed");
    }
  });

  test("a chat that holds the rules from before it is sent them once", () => {
    // What a chat's last turn stored before the rule existed: the same rules without it.
    const priorPreamble = turnPreambleHashes(ctx(), EXECUTION, {});
    const next = ctx({ engine: "claude" });
    expect(composeTurnPrompt({ ...next, priorPreamble }, true, EXECUTION, {})).toContain(RULE);
    expect(composeTurnPrompt({ ...next, priorPreamble: turnPreambleHashes(next, EXECUTION, {}) }, true, EXECUTION, {})).not.toContain(RULE);
  });

  test("no other engine, no native command and no managed runtime is told so", () => {
    for (const engine of ["codex", "opencode", "pi", undefined] as const) {
      expect(composeTurnPrompt(ctx({ engine }), false, EXECUTION, {})).not.toContain(RULE);
    }
    expect(composeTurnPrompt(ctx({ engine: "claude", commandName: "compact" }), true, EXECUTION, {})).toBe("USER");
    expect(composeTurnPrompt(ctx({ engine: "claude" }), false, { ...EXECUTION, runtime: "managed" }, {})).not.toContain(RULE);
  });
});

describe("memory guidance", () => {
  test("a fresh session with memory and gateway tools is told once how the memory tools work", () => {
    const prompt = composeTurnPrompt(ctx({ memoryEnabled: true }), false, EXECUTION);
    expect(prompt).toContain(MEMORY_TURN_GUIDANCE);
    // With the operating rules, before the bootstrap history and the per-turn material.
    expect(prompt.indexOf(MEMORY_TURN_GUIDANCE)).toBeGreaterThan(prompt.indexOf(R));
    expect(prompt.indexOf(MEMORY_TURN_GUIDANCE)).toBeLessThan(prompt.indexOf("BOOT"));
  });

  test("a resumed session is not told again; its history already holds the rules", () => {
    const prompt = composeTurnPrompt(ctx({ memoryEnabled: true }), true, EXECUTION);
    expect(prompt).not.toContain("<memory_rules>");
    expect(prompt).toContain("TURN");
  });

  test("a session that cannot reach the gateway gets the honest no-tools text", () => {
    const noTools: ExecutionCapabilitySnapshot = {
      ...EXECUTION,
      facilities: { ...EXECUTION.facilities, tools: { availability: "unsupported", access: { kind: "none" } } },
    };
    const prompt = composeTurnPrompt(ctx({ memoryEnabled: true }), false, noTools);
    expect(prompt).toContain(MEMORY_TURN_GUIDANCE_NO_TOOLS);
    expect(prompt).not.toContain("memory_remember");
  });

  test("an internal origin keeps the memory tools text; they work on every origin", () => {
    const prompt = composeTurnPrompt(ctx({ memoryEnabled: true, origin: "product:automation" }), false, EXECUTION);
    expect(prompt).toContain(MEMORY_TURN_GUIDANCE);
  });

  test("a deployment without memory says nothing about it", () => {
    const prompt = composeTurnPrompt(ctx(), false, EXECUTION);
    expect(prompt).not.toContain("<memory_rules>");
  });

  test("an unreachable memory service is named in the turn context instead of reading as empty", () => {
    const { turnContext } = frameTurnContexts({ recall: { rendered: "", degraded: true }, skillCatalogPage: null, resourceSnapshot: null });
    expect(turnContext).toBe(MEMORY_UNAVAILABLE_NOTE);
    expect(frameTurnContexts({ recall: { rendered: "MEMORY", degraded: false }, skillCatalogPage: null, resourceSnapshot: null }).turnContext).toBe("MEMORY");
  });
});

describe("resumed preamble dedupe", () => {
  const catalog = "<skill_catalog>\nCATALOG_JSON\n</skill_catalog>\n\n";
  const env = { PRODUCT_CHILD_THREADS: "off" };
  const context = (over: Parameters<typeof ctx>[0] = {}) => ({ ...ctx({ skillCatalogContext: catalog, ...over }) });

  test("a resumed session that already holds the rules and catalog gets neither again", () => {
    const priorPreamble = turnPreambleHashes(context(), EXECUTION, env);
    const out = composeTurnPrompt({ ...context(), priorPreamble }, true, EXECUTION, env);
    expect(out).toBe(`TURN${userRequest("USER")}`);
  });

  test("a changed block is sent again while an unchanged one stays out", () => {
    const held = turnPreambleHashes(context(), EXECUTION, env);
    const newCatalog = "<skill_catalog>\nOTHER_JSON\n</skill_catalog>\n\n";
    expect(composeTurnPrompt({ ...context({ skillCatalogContext: newCatalog }), priorPreamble: held }, true, EXECUTION, env))
      .toBe(`${newCatalog}TURN${userRequest("USER")}`);
    const rulesChanged = { ...held, rules: "older-rules" };
    expect(composeTurnPrompt({ ...context(), priorPreamble: rulesChanged }, true, EXECUTION, env))
      .toBe(`${P}${W}${S}TURN${userRequest("USER")}`);
  });

  test("a resumed session gets the bot roster again only when it changed", () => {
    const bots = "<bot_delegation_policy>\n[]\n</bot_delegation_policy>\n";
    const held = turnPreambleHashes(context({ botContext: bots }), EXECUTION, env);
    expect(composeTurnPrompt({ ...context({ botContext: bots }), priorPreamble: held }, true, EXECUTION, env))
      .toBe(`TURN${userRequest("USER")}`);
    const changed = "<bot_delegation_policy>\n[1]\n</bot_delegation_policy>\n";
    expect(composeTurnPrompt({ ...context({ botContext: changed }), priorPreamble: held }, true, EXECUTION, env))
      .toBe(`${changed}TURN${userRequest("USER")}`);
    const storedBeforeBots = { rules: held.rules, catalog: held.catalog };
    expect(composeTurnPrompt({ ...context({ botContext: bots }), priorPreamble: storedBeforeBots }, true, EXECUTION, env))
      .toBe(`${bots}TURN${userRequest("USER")}`);
  });

  test("a resumed session omits unchanged resourceContext across runs and re-sends on change or legacy hash", () => {
    const baseSnapshot = (bindingId: string, sampleNames: string[]): ResourceAccessSnapshot => ({
      version: 1,
      sandboxFilesystemAuthoritative: false,
      exactInventoryTool: "resource_catalog_search",
      inventory: [{ provider: "github", status: "available", sampleNames, sampleCount: sampleNames.length, hasMore: false }],
      runBindings: [{ bindingId, provider: "github", kind: "code.repository", locator: { type: "github.repository", repository: "acme/api" } }],
    });
    const runA = formatResourceAccessContext(baseSnapshot("rb_run_a", ["acme/api"]));
    const runB = formatResourceAccessContext(baseSnapshot("rb_run_b", ["acme/api"]));
    const changed = formatResourceAccessContext(baseSnapshot("rb_run_b", ["acme/web"]));
    expect(runA).toBe(runB);
    expect(runA).not.toContain("rb_run_a");

    const held = turnPreambleHashes(context({ resourceContext: runA }), EXECUTION, env);

    expect(composeTurnPrompt({ ...context({ resourceContext: runB }), priorPreamble: held }, true, EXECUTION, env))
      .toBe(`TURN${userRequest("USER")}`);
    expect(composeTurnPrompt({ ...context({ resourceContext: changed }), priorPreamble: held }, true, EXECUTION, env))
      .toBe(`${changed}TURN${userRequest("USER")}`);

    const legacyHeld = { rules: held.rules, catalog: held.catalog, bots: held.bots };
    expect(composeTurnPrompt({ ...context({ resourceContext: runB }), priorPreamble: legacyHeld }, true, EXECUTION, env))
      .toBe(`${runB}TURN${userRequest("USER")}`);
    expect(composeTurnPrompt({ ...context({ resourceContext: runB }), priorPreamble: held }, false, EXECUTION, env))
      .toBe(`${R}BOOT${P}${W}${S}${catalog}${runB}TURN${userRequest("USER")}`);

    const emptyHeld = turnPreambleHashes(context({ resourceContext: "" }), EXECUTION, env);
    expect(composeTurnPrompt({ ...context({ resourceContext: runA }), priorPreamble: emptyHeld }, true, EXECUTION, env))
      .toBe(`${runA}TURN${userRequest("USER")}`);
    expect(composeTurnPrompt({ ...context({ resourceContext: "" }), priorPreamble: held }, true, EXECUTION, env))
      .toBe(`TURN${userRequest("USER")}`);
  });

  test("a fresh session gets everything whatever an earlier session held", () => {
    const priorPreamble = turnPreambleHashes(context(), EXECUTION, env);
    expect(composeTurnPrompt({ ...context(), priorPreamble }, false, EXECUTION, env))
      .toBe(`${R}BOOT${P}${W}${S}${catalog}TURN${userRequest("USER")}`);
  });

  test("a pinned skill changes the rules hash, so the next unpinned turn gets discovery again", () => {
    const pinned = turnPreambleHashes(context({ skillContext: "PINNED\n" }), EXECUTION, env);
    expect(composeTurnPrompt({ ...context(), priorPreamble: pinned }, true, EXECUTION, env))
      .toBe(`${P}${W}${S}${catalog}TURN${userRequest("USER")}`);
  });

  test("a resumed turn that skips catalog prefill preserves the held catalog hash", () => {
    const held = turnPreambleHashes(context(), EXECUTION, env, false);
    const skippedCtx = { ...context({ skillCatalogContext: "" }), priorPreamble: held };
    expect(composeTurnPrompt(skippedCtx, true, EXECUTION, env)).toBe(`TURN${userRequest("USER")}`);

    const afterSkip = turnPreambleHashes(skippedCtx, EXECUTION, env, true);
    expect(afterSkip.catalog).toBe(held.catalog);
    expect(composeTurnPrompt({ ...context(), priorPreamble: afterSkip }, true, EXECUTION, env))
      .toBe(`TURN${userRequest("USER")}`);

    const otherCatalog = "<skill_catalog>\nOTHER_JSON\n</skill_catalog>\n\n";
    expect(
      composeTurnPrompt(
        { ...context({ skillCatalogContext: otherCatalog }), priorPreamble: afterSkip },
        true,
        EXECUTION,
        env,
      ),
    ).toBe(`${otherCatalog}TURN${userRequest("USER")}`);

    // Fresh turns never inherit a prior catalog hash.
    const freshEmpty = turnPreambleHashes(skippedCtx, EXECUTION, env, false);
    expect(freshEmpty.catalog).not.toBe(held.catalog);

    // Pinned-skill turns clear the catalog hash even on resume.
    const pinnedResumed = turnPreambleHashes(
      { ...context({ skillContext: "PINNED\n", skillCatalogContext: "" }), priorPreamble: held },
      EXECUTION,
      env,
      true,
    );
    expect(pinnedResumed.catalog).not.toBe(held.catalog);
  });

  test("the workspace notice follows the turn context", () => {
    expect(compose({ ...ctx(), workspaceNotice: "NOTICE\n" } as never, true))
      .toBe(`${P}${W}${S}TURN${"NOTICE\n"}${userRequest("USER")}`);
  });
});

describe("composeRunTurnPrompt", () => {
  const runCtx = (over: Partial<EngineRunContext> = {}): EngineRunContext => ({
    runId: "run-1",
    prompt: "USER",
    bootstrapContext: "",
    turnContext: "",
    workdir: "/work",
    signal: new AbortController().signal,
    emit: async () => undefined,
    setSummary: () => {},
    ...over,
  });

  test("waits for the gathered context, records the retrieval, then composes with it", async () => {
    const order: string[] = [];
    const ctxValue = runCtx({
      pendingTurnContext: Promise.resolve({
        parts: { bootstrapContext: "BOOT", unseenTurnsContext: "", turnContext: "MEMORY\n", resourceContext: "", skillCatalogContext: "", botContext: "" },
        recordRetrieval: async () => {
          order.push("ledger");
        },
      }),
    });
    const prompt = await composeRunTurnPrompt(ctxValue, false, EXECUTION);
    order.push("composed");
    expect(prompt).toContain("BOOT");
    expect(prompt).toContain("MEMORY\n<current_user_request>");
    expect(order).toEqual(["ledger", "composed"]);
    expect(ctxValue.deliveredPreamble).toEqual(turnPreambleHashes(ctxValue, EXECUTION));
  });

  test("a gathering failure rejects the compose, so the turn fails instead of running without context", async () => {
    const failure = new Error("history unavailable");
    const pending = Promise.reject(failure);
    pending.catch(() => {});
    await expect(composeRunTurnPrompt(runCtx({ pendingTurnContext: pending }), true, EXECUTION)).rejects.toBe(failure);
  });

  test("a native command leaves no preamble behind, so the next turn sends the blocks again", async () => {
    const ctxValue = runCtx({ prompt: "/compact", commandName: "compact" });
    expect(await composeRunTurnPrompt(ctxValue, true, EXECUTION)).toBe("/compact");
    expect(ctxValue.deliveredPreamble).toBeNull();
  });

  test("forwards resumed to turnPreambleHashes so skipped catalog prefill keeps the held hash only on resume", async () => {
    const held = turnPreambleHashes(
      {
        prompt: "deploy",
        bootstrapContext: "",
        turnContext: "",
        skillCatalogContext: "<skill_catalog>\nPAGE\n</skill_catalog>\n\n",
      },
      EXECUTION,
      process.env,
      false,
    );
    const resumedCtx = runCtx({ skillCatalogContext: "", priorPreamble: held });
    await composeRunTurnPrompt(resumedCtx, true, EXECUTION);
    expect(resumedCtx.deliveredPreamble?.catalog).toBe(held.catalog);

    const freshCtx = runCtx({ skillCatalogContext: "", priorPreamble: held });
    await composeRunTurnPrompt(freshCtx, false, EXECUTION);
    expect(freshCtx.deliveredPreamble?.catalog).not.toBe(held.catalog);
  });
});

describe("resumed recalled memory deduplication", () => {
  const env = { PRODUCT_CHILD_THREADS: "off" };
  const entry = (line: string) => ({ key: memoryItemKey(line), line });
  const factA = entry("- [org] Org persona: always write tests");
  const factB = entry("- [org] API port is 3201");
  const factC = entry("- [personal] Prefers concise summaries");

  test("fresh session receives full recalled memory even if priorPreamble carries those keys", () => {
    const priorPreamble = {
      ...turnPreambleHashes(ctx({ turnContext: "" }), EXECUTION, env),
      memoryKeys: [factA.key, factB.key],
    };
    const out = composeTurnPrompt(
      { ...ctx({ turnContext: "" }), recalledMemory: { entries: [factA, factB] }, priorPreamble },
      false,
      EXECUTION,
      env,
    );
    expect(out).toContain(`${BLOCK_HEADER}\n${factA.line}\n${factB.line}\n${BLOCK_FOOTER}\n\n`);
  });

  test("resumed session omits duplicate memory facts along with header and footer", () => {
    const turn1Ctx = { ...ctx({ turnContext: "" }), recalledMemory: { entries: [factA, factB] } };
    const held = turnPreambleHashes(turn1Ctx, EXECUTION, env, false);
    expect(held.memoryKeys).toEqual([factA.key, factB.key]);

    const turn2Out = composeTurnPrompt(
      { ...ctx({ turnContext: "" }), recalledMemory: { entries: [factA, factB] }, priorPreamble: held },
      true,
      EXECUTION,
      env,
    );
    expect(turn2Out).toBe(userRequest("USER"));
    expect(turn2Out).not.toContain(BLOCK_HEADER);
    expect(turn2Out).not.toContain(BLOCK_FOOTER);
  });

  test("resumed session emits only novel memory facts and preserves degraded outage notes", () => {
    const held = turnPreambleHashes(
      { ...ctx({ turnContext: "" }), recalledMemory: { entries: [factA, factB] } },
      EXECUTION,
      env,
      false,
    );

    const partialOut = composeTurnPrompt(
      { ...ctx({ turnContext: "" }), recalledMemory: { entries: [factA, factC] }, priorPreamble: held },
      true,
      EXECUTION,
      env,
    );
    expect(partialOut).toBe(`${BLOCK_HEADER}\n${factC.line}\n${BLOCK_FOOTER}\n\n${userRequest("USER")}`);

    const degradedOut = composeTurnPrompt(
      { ...ctx({ turnContext: "" }), recalledMemory: { entries: [factA], degraded: true }, priorPreamble: held },
      true,
      EXECUTION,
      env,
    );
    expect(degradedOut).toBe(`${MEMORY_UNAVAILABLE_NOTE}${userRequest("USER")}`);
  });

  test("accumulates memoryKeys across resumed turns (including recall-free turns) and caps at 64", () => {
    const h1 = turnPreambleHashes(
      { ...ctx({ turnContext: "" }), recalledMemory: { entries: [factA] } },
      EXECUTION,
      env,
      false,
    );
    // Turn 2: no recall (e.g. short acknowledgement) still carries Turn 1 keys forward
    const h2 = turnPreambleHashes(
      { ...ctx({ turnContext: "" }), recalledMemory: null, priorPreamble: h1 },
      EXECUTION,
      env,
      true,
    );
    expect(h2.memoryKeys).toEqual([factA.key]);

    // Turn 3: adds factB and factC
    const h3 = turnPreambleHashes(
      { ...ctx({ turnContext: "" }), recalledMemory: { entries: [factB, factC] }, priorPreamble: h2 },
      EXECUTION,
      env,
      true,
    );
    expect(h3.memoryKeys).toEqual([factA.key, factB.key, factC.key]);

    // Cap at MAX_PREAMBLE_MEMORY_KEYS (64), retaining the most recent keys
    const manyEntries = Array.from({ length: 70 }, (_, i) => entry(`- fact-${i}`));
    const capped = turnPreambleHashes(
      { ...ctx({ turnContext: "" }), recalledMemory: { entries: manyEntries }, priorPreamble: h3 },
      EXECUTION,
      env,
      true,
    );
    expect(capped.memoryKeys).toHaveLength(MAX_PREAMBLE_MEMORY_KEYS);
    expect(capped.memoryKeys?.[0]).toBe(manyEntries[6]!.key);
    expect(capped.memoryKeys?.at(-1)).toBe(manyEntries[69]!.key);
  });

  test("post-/compact (priorPreamble: null) and legacy rows without memoryKeys resend full memory and self-heal", () => {
    const afterCompact = composeTurnPrompt(
      { ...ctx({ turnContext: "" }), recalledMemory: { entries: [factA] }, priorPreamble: null },
      true,
      EXECUTION,
      env,
    );
    expect(afterCompact).toContain(factA.line);

    const legacy = turnPreambleHashes(ctx({ turnContext: "" }), EXECUTION, env);
    expect(legacy.memoryKeys).toBeUndefined();
    const legacyOut = composeTurnPrompt(
      { ...ctx({ turnContext: "" }), recalledMemory: { entries: [factA] }, priorPreamble: legacy },
      true,
      EXECUTION,
      env,
    );
    expect(legacyOut).toBe(`${BLOCK_HEADER}\n${factA.line}\n${BLOCK_FOOTER}\n\n${userRequest("USER")}`);
    const healed = turnPreambleHashes(
      { ...ctx({ turnContext: "" }), recalledMemory: { entries: [factA] }, priorPreamble: legacy },
      EXECUTION,
      env,
      true,
    );
    expect(healed.memoryKeys).toEqual([factA.key]);
  });
});

describe("instruction capability gating, ceilings, and botIdentity dedupe", () => {
  const env = { PRODUCT_CHILD_THREADS: "off" };
  const noDesktop: ExecutionCapabilitySnapshot = {
    ...EXECUTION,
    facilities: {
      ...EXECUTION.facilities,
      desktop: { availability: "unsupported", access: { kind: "none" } },
      browser: { availability: "unsupported", access: { kind: "none" } },
    },
  };
  const withoutGateway: ExecutionCapabilitySnapshot = {
    ...noDesktop,
    facilities: {
      ...noDesktop.facilities,
      tools: { availability: "unsupported", access: { kind: "none" } },
    },
  };

  test("omits browser operating rules when desktop and browser are both unsupported", () => {
    const core = operatingRulesPrompt(noDesktop);
    expect(core).toContain("<operating_rules>");
    expect(core).toContain("do NOT sleep-and-retry");
    expect(core).not.toContain("prefer bounded DOM/locator actions");
    expect(core).not.toContain("viewport screenshot");
    expect(core).not.toContain("Inspection screenshots");
    expect(core.length).toBeLessThan(540);

    const freshOut = composeTurnPrompt(ctx(), false, noDesktop, env);
    expect(freshOut.startsWith(core)).toBe(true);
    expect(operatingRulesPrompt(EXECUTION)).toBe(AGENT_OPERATING_RULES);
  });

  test("omits workflow_routing and skill_discovery when gateway tools are unreachable", () => {
    const freshOut = composeTurnPrompt(ctx(), false, withoutGateway, env);
    expect(freshOut).not.toContain("<workflow_routing>");
    expect(freshOut).not.toContain("automation_create");
    expect(freshOut).not.toContain("<skill_discovery>");
    expect(freshOut).not.toContain("skills_list");

    const resumedOut = composeTurnPrompt(ctx(), true, withoutGateway, env);
    expect(resumedOut).not.toContain("<workflow_routing>");
    expect(resumedOut).not.toContain("<skill_discovery>");
  });

  test("keeps delegation_routing compact while preserving every rule", () => {
    const out = composeTurnPrompt(ctx(), true, EXECUTION, { PRODUCT_CHILD_THREADS: "on" });
    const match = out.match(/<delegation_routing>[\s\S]*?<\/delegation_routing>\n\n/);
    expect(match).not.toBeNull();
    expect(match![0].length).toBeLessThan(960);
  });

  test("deduplicates botIdentity on resumed turns and resends when rules change or on legacy rows", () => {
    const idV1 = "<bot_assignment>\nStanding rules:\nCite every claim.\n</bot_assignment>\n";
    const idV2 = "<bot_assignment>\nStanding rules:\nCite every claim and date.\n</bot_assignment>\n";

    // Fresh turn emits botIdentity immediately before turnContext
    const freshOut = composeTurnPrompt(ctx({ botIdentity: idV1 }), false, EXECUTION, env);
    expect(freshOut).toContain(`${idV1}TURN`);

    const held = turnPreambleHashes(ctx({ botIdentity: idV1 }), EXECUTION, env);
    expect(typeof held.botIdentity).toBe("string");

    // Resumed turn with same botIdentity omits it
    const resumedSame = composeTurnPrompt(
      { ...ctx({ botIdentity: idV1 }), priorPreamble: held },
      true,
      EXECUTION,
      env,
    );
    expect(resumedSame).toBe(`TURN${userRequest("USER")}`);

    // Resumed turn with updated bot rules resends botIdentity
    const resumedChanged = composeTurnPrompt(
      { ...ctx({ botIdentity: idV2 }), priorPreamble: held },
      true,
      EXECUTION,
      env,
    );
    expect(resumedChanged).toBe(`${idV2}TURN${userRequest("USER")}`);

    // Legacy row without botIdentity hash resends botIdentity
    const legacy = { rules: held.rules, catalog: held.catalog, bots: held.bots };
    const resumedLegacy = composeTurnPrompt(
      { ...ctx({ botIdentity: idV1 }), priorPreamble: legacy },
      true,
      EXECUTION,
      env,
    );
    expect(resumedLegacy).toBe(`${idV1}TURN${userRequest("USER")}`);

    // Non-bot turn omits botIdentity from preambleHashes
    expect(turnPreambleHashes(ctx(), EXECUTION, env).botIdentity).toBeUndefined();
  });
});
