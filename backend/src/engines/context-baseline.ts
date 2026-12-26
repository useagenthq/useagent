/**
 * Deterministic offline baseline for prompt/context injection and gateway tool
 * schemas. Calls the real production builders so every measurement reflects
 * what engines actually receive.
 */
import { composeBotAssignment, composeBotContext } from "../bots/prompt-context";
import {
  gatewayToolListDescriptors,
  type GatewayToolDescriptor,
  type GatewayToolListOptions,
} from "../knowledge/gateway/operation-registry";
import { BLOCK_FOOTER, BLOCK_HEADER } from "../memory/team-memory";
import type { ResourceAccessSnapshot } from "../resources/access-snapshot";
import { BOT_HANDOFF_RUN_ORIGIN } from "../runs/origin";
import { formatThreadPreamble } from "../runs/thread-history";
import { formatSkillCatalogPrefill } from "../skills/catalog";
import type { SkillCatalogEntry } from "../skills/repo";
import { isShortAcknowledgement } from "../worker-turn-context";
import { buildExecutionCapabilitySnapshot } from "./execution-capabilities";
import { frameTurnContexts } from "./turn-contexts";
import { turnPreambleHashes, type TurnPromptContext } from "./turn-prompt";
import {
  estimateTextTokens,
  measureTurnPrompt,
  type TurnPromptMeasurement,
} from "./turn-prompt-metrics";

export interface ContextBaselineScenario {
  readonly name: string;
  readonly description: string;
  readonly measurement: TurnPromptMeasurement;
}

export interface GatewayToolSizeEntry {
  readonly name: string;
  readonly chars: number;
  readonly utf8Bytes: number;
  readonly estimatedTokens: number;
}

export interface GatewayToolModeMeasurement {
  readonly toolCount: number;
  readonly chars: number;
  readonly utf8Bytes: number;
  readonly estimatedTokens: number;
  readonly topTools: readonly GatewayToolSizeEntry[];
}

export interface GatewayToolBaseline {
  readonly direct: GatewayToolModeMeasurement;
  readonly compact: GatewayToolModeMeasurement;
  readonly compactSavings: {
    readonly charsSaved: number;
    readonly utf8BytesSaved: number;
    readonly estimatedTokensSaved: number;
    readonly reductionShare: number;
  };
}

export interface ContextBaselineReport {
  readonly estimator: "utf8_bytes_div_4_ceil";
  readonly scenarios: readonly ContextBaselineScenario[];
  readonly gatewayTools: GatewayToolBaseline;
}

const BASE_ENV: Readonly<Record<string, string | undefined>> = {
  FRONTEND_ORIGIN: "https://app.useagent.org",
  PRODUCT_CHILD_THREADS: "on",
};

const BASE_CAPABILITIES = buildExecutionCapabilitySnapshot(
  { runtime: "sandbox", workspaceRoot: "/root/work", gatewayAvailable: true, desktopAvailability: "on_demand" },
  BASE_ENV,
);

const MEMORY_FACTS = [
  "- [org] Deployments require CI green on main and run the release migration script before swapping containers.",
  "- [org] Backend API tests run against an isolated Postgres database passed via TEST_DATABASE_URL and TEST_ADMIN_URL.",
  "- [org] Pull requests use imperative plain-word commit subjects without conventional prefixes and keep one change per PR.",
  "- [personal] Prefer concise summaries showing exact command outputs, changed file links, and any checks that could not run.",
  "- [org] Route backend requests from the frontend through backendFetch so org cookies and error handling stay unified.",
  "- [org] Database migrations start with fast-deploy expansion-safe and are stamped above the journal tail.",
];

const SKILL_TOPICS = [
  ["release", "deploy", "migration"],
  ["testing", "database", "postgres"],
  ["github", "pull-request", "review"],
  ["frontend", "ui", "tokens"],
  ["backend", "gateway", "security"],
  ["incident", "triage", "rollback"],
  ["docs", "changelog", "guide"],
  ["browser", "qa", "verification"],
  ["automation", "schedule", "cron"],
];

function renderSampleMemory(targetChars: number, count: number): string {
  const lines: string[] = [];
  let used = 0;
  for (let i = 0; i < count; i += 1) {
    const base = MEMORY_FACTS[i % MEMORY_FACTS.length]!;
    const line = i >= MEMORY_FACTS.length ? `${base} (note ${i + 1})` : base;
    if (used + line.length + 1 > targetChars) break;
    lines.push(line);
    used += line.length + 1;
  }
  return lines.length === 0 ? "" : `${BLOCK_HEADER}\n${lines.join("\n")}\n${BLOCK_FOOTER}\n\n`;
}

function makeSkillEntries(count: number): SkillCatalogEntry[] {
  return Array.from({ length: count }, (_, idx) => {
    const tags = SKILL_TOPICS[idx % SKILL_TOPICS.length]!;
    return {
      id: `skill-00000000-0000-4000-8000-${String(idx + 1).padStart(12, "0")}`,
      kind: idx % 3 === 0 ? "playbook" : "skill",
      name: `Workflow ${String(idx + 1).padStart(2, "0")}: ${tags[0]} ${tags[1]} checklist`,
      description: `Standard procedure for ${tags.join(", ")} tasks with verification and rollback checks.`,
      tags: [...tags, "workflow", "org"],
      currentVersion: (idx % 4) + 1,
    };
  });
}

function makeResourceSnapshot(providerCount: number, samplesPerProvider: number): ResourceAccessSnapshot {
  const providers = ["github", "google_drive", "linear", "slack"];
  return {
    version: 1,
    sandboxFilesystemAuthoritative: false,
    exactInventoryTool: "resource_catalog_search",
    inventory: providers.slice(0, providerCount).map((provider) => {
      const sampleNames = Array.from(
        { length: samplesPerProvider },
        (_, idx) => `${provider}-workspace-resource-${String(idx + 1).padStart(2, "0")}`,
      );
      return { provider, status: "available" as const, sampleNames, sampleCount: sampleNames.length, hasMore: samplesPerProvider >= 10 };
    }),
    runBindings: [{
      bindingId: "bind-01",
      provider: "github",
      kind: "github_repository",
      locator: { owner: "useagenthq", repo: "useagent", ref: "main" },
      capabilities: ["read", "write"],
      provenance: "explicit",
    }],
  };
}

function makeBots(count: number) {
  const roles = [
    ["Night Triage", "Incident analyst", "claude"],
    ["Release Steward", "Release coordinator", "codex"],
    ["Docs Keeper", "Documentation editor", "opencode"],
    ["QA Runner", "Verification engineer", "pi"],
  ] as const;
  return Array.from({ length: count }, (_, idx) => {
    const [baseName, title, engine] = roles[idx % roles.length]!;
    return { id: `bot-${String(idx + 1).padStart(2, "0")}`, name: idx < roles.length ? baseName : `${baseName} ${idx + 1}`, title, engine };
  });
}

function makeBootstrapContext(): string {
  return formatThreadPreamble([1, 2, 3].map((turn) => ({
    prompt: `Check turn ${turn} details for the release migration workflow and report any failing checks.`,
    status: "completed" as const,
    summary: `Reviewed turn ${turn}: verified migration header, checked backend/src/engines/turn-prompt.ts and backend/src/runs/spend.ts, and confirmed all unit assertions pass.`,
  })));
}

function measureGatewayToolMode(tools: readonly GatewayToolDescriptor[]): GatewayToolModeMeasurement {
  const serialized = JSON.stringify(tools);
  const topTools = tools
    .map((tool) => {
      const json = JSON.stringify(tool);
      return { name: tool.name, chars: json.length, utf8Bytes: Buffer.byteLength(json, "utf8"), estimatedTokens: estimateTextTokens(json) };
    })
    .sort((a, b) => b.utf8Bytes - a.utf8Bytes || a.name.localeCompare(b.name))
    .slice(0, 5);
  return { toolCount: tools.length, chars: serialized.length, utf8Bytes: Buffer.byteLength(serialized, "utf8"), estimatedTokens: estimateTextTokens(serialized), topTools };
}

function buildScenarioList(): ContextBaselineScenario[] {
  const typicalPrompt = "Run the release deploy migration checklist and verify backend testing database workflow.";
  const followupPrompt = "Check frontend ui tokens and browser qa verification plus docs changelog guide.";
  const shortAckPrompt = "ok";
  const typicalSkills = makeSkillEntries(12);
  const typicalResources = makeResourceSnapshot(3, 5);
  const typicalBots = makeBots(3);
  const typicalMemory = renderSampleMemory(1200, 8);
  const typicalCatalogPage = formatSkillCatalogPrefill(typicalSkills, typicalPrompt);

  const typicalFrames = frameTurnContexts({ recall: { rendered: typicalMemory, degraded: false }, skillCatalogPage: typicalCatalogPage, resourceSnapshot: typicalResources });
  const heavyFrames = frameTurnContexts({
    recall: { rendered: renderSampleMemory(2000, 30), degraded: false },
    skillCatalogPage: formatSkillCatalogPrefill(makeSkillEntries(20), SKILL_TOPICS.flat().join(" ")),
    resourceSnapshot: makeResourceSnapshot(4, 10),
  });
  const followupFrames = frameTurnContexts({
    recall: { rendered: typicalMemory, degraded: false },
    skillCatalogPage: formatSkillCatalogPrefill(typicalSkills, followupPrompt),
    resourceSnapshot: typicalResources,
  });
  const shortAckFrames = frameTurnContexts({
    recall: isShortAcknowledgement(shortAckPrompt) ? null : { rendered: typicalMemory, degraded: false },
    skillCatalogPage: formatSkillCatalogPrefill(typicalSkills, shortAckPrompt),
    resourceSnapshot: typicalResources,
  });
  const delegatedFrames = frameTurnContexts({
    recall: { rendered: typicalMemory, degraded: false },
    skillCatalogPage: typicalCatalogPage,
    resourceSnapshot: typicalResources,
    botIdentity: composeBotAssignment({ name: "Release Steward", title: "Release coordinator", rules: "Verify migration safety and cite exact test commands." }, "delegated"),
  });

  const freshMinimalCtx: TurnPromptContext = { prompt: "Fix the failing unit test.", bootstrapContext: "", turnContext: "", orgId: "org-baseline", origin: null, threadId: "thread-baseline" };
  const freshTypicalCtx: TurnPromptContext = {
    prompt: typicalPrompt,
    bootstrapContext: "",
    turnContext: typicalFrames.turnContext,
    memoryEnabled: true,
    resourceContext: typicalFrames.resourceContext,
    skillCatalogContext: typicalFrames.skillCatalogContext,
    botContext: composeBotContext(typicalBots),
    orgId: "org-baseline",
    origin: null,
    threadId: "thread-baseline",
  };
  const freshHeavyCtx: TurnPromptContext = {
    ...freshTypicalCtx,
    bootstrapContext: makeBootstrapContext(),
    turnContext: heavyFrames.turnContext,
    resourceContext: heavyFrames.resourceContext,
    skillCatalogContext: heavyFrames.skillCatalogContext,
    botContext: composeBotContext(makeBots(10)),
  };
  const typicalPreamble = turnPreambleHashes(freshTypicalCtx, BASE_CAPABILITIES, BASE_ENV);
  const delegatedBaseCtx: TurnPromptContext = {
    ...freshTypicalCtx,
    turnContext: delegatedFrames.turnContext,
    botContext: composeBotContext(typicalBots, { self: "Release Steward" }),
    origin: BOT_HANDOFF_RUN_ORIGIN,
  };
  const delegatedPreamble = turnPreambleHashes(delegatedBaseCtx, BASE_CAPABILITIES, BASE_ENV);
  const measure = (ctx: TurnPromptContext, resumed: boolean) => measureTurnPrompt(ctx, resumed, BASE_CAPABILITIES, BASE_ENV);

  return [
    { name: "fresh-minimal", description: "Fresh sandbox turn without memory, skills, resources, bots, or bootstrap.", measurement: measure(freshMinimalCtx, false) },
    { name: "fresh-typical", description: "Fresh sandbox turn with memory, matching skills, 3 resource providers, and 3 bots.", measurement: measure(freshTypicalCtx, false) },
    { name: "fresh-heavy", description: "Fresh sandbox turn near memory cap, 20 matching skills, 4x10 resources, 10 bots, and 3-turn bootstrap.", measurement: measure(freshHeavyCtx, false) },
    { name: "resumed-typical-unchanged", description: "Resumed turn with unchanged preamble hashes.", measurement: measure({ ...freshTypicalCtx, priorPreamble: typicalPreamble }, true) },
    { name: "resumed-typical-catalog-changed", description: "Resumed turn where follow-up prompt shifts the matched skill catalog page.", measurement: measure({ ...freshTypicalCtx, prompt: followupPrompt, turnContext: followupFrames.turnContext, skillCatalogContext: followupFrames.skillCatalogContext, priorPreamble: typicalPreamble }, true) },
    { name: "resumed-short-ack", description: "Resumed turn with short ack 'ok' (memory recall skipped; skill catalog uses no-match page).", measurement: measure({ ...freshTypicalCtx, prompt: shortAckPrompt, turnContext: shortAckFrames.turnContext, skillCatalogContext: shortAckFrames.skillCatalogContext, priorPreamble: typicalPreamble }, true) },
    { name: "resumed-bot-delegated", description: "Bot-owned delegated resumed turn with bot assignment, memory, resources, and unchanged preamble.", measurement: measure({ ...delegatedBaseCtx, priorPreamble: delegatedPreamble }, true) },
  ];
}

export function measureContextBaseline(): ContextBaselineReport {
  const toolOptions: GatewayToolListOptions = { childSessions: true, slack: true, productChildThreads: true, bots: true };
  const direct = measureGatewayToolMode(gatewayToolListDescriptors(toolOptions, { GATEWAY_COMPACT_TOOLS: "0" }));
  const compact = measureGatewayToolMode(gatewayToolListDescriptors(toolOptions, { GATEWAY_COMPACT_TOOLS: "1" }));
  const utf8BytesSaved = direct.utf8Bytes - compact.utf8Bytes;
  return {
    estimator: "utf8_bytes_div_4_ceil",
    scenarios: buildScenarioList(),
    gatewayTools: {
      direct,
      compact,
      compactSavings: {
        charsSaved: direct.chars - compact.chars,
        utf8BytesSaved,
        estimatedTokensSaved: direct.estimatedTokens - compact.estimatedTokens,
        reductionShare: direct.utf8Bytes === 0 ? 0 : utf8BytesSaved / direct.utf8Bytes,
      },
    },
  };
}

const pct = (share: number): string => `${(share * 100).toFixed(1)}%`;

export function formatContextBaselineJson(report: ContextBaselineReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

export function formatContextBaselineMarkdown(report: ContextBaselineReport): string {
  const lines: string[] = [
    "# Context Injection Baseline",
    "",
    `Estimator: \`${report.estimator}\` (deterministic UTF-8 bytes / 4, rounded up).`,
    "",
    "## Prompt & Context Injection Scenarios",
    "",
    "| Scenario | Total chars | Est. tokens | Prompt chars | Overhead chars | Overhead % | Active sections |",
    "| --- | ---: | ---: | ---: | ---: | ---: | --- |",
  ];
  for (const scenario of report.scenarios) {
    const m = scenario.measurement;
    const sections = m.sections.map((s) => `${s.name}:${s.chars}c/${s.estimatedTokens}t`).join(", ");
    lines.push(`| ${scenario.name} | ${m.totalChars} | ${m.totalEstimatedTokens} | ${m.promptChars} | ${m.overheadChars} | ${pct(m.overheadShare)} | ${sections} |`);
  }
  const g = report.gatewayTools;
  lines.push(
    "",
    "## Gateway Tool Schemas",
    "",
    "| Mode | Tools | Chars | UTF-8 bytes | Est. tokens |",
    "| --- | ---: | ---: | ---: | ---: |",
    `| direct | ${g.direct.toolCount} | ${g.direct.chars} | ${g.direct.utf8Bytes} | ${g.direct.estimatedTokens} |`,
    `| compact | ${g.compact.toolCount} | ${g.compact.chars} | ${g.compact.utf8Bytes} | ${g.compact.estimatedTokens} |`,
    "",
    `Compact savings: ${g.compactSavings.charsSaved} chars, ${g.compactSavings.utf8BytesSaved} bytes, ${g.compactSavings.estimatedTokensSaved} est. tokens (${pct(g.compactSavings.reductionShare)} reduction).`,
    "",
    "Top 5 heaviest direct gateway tools:",
    "",
    "| Tool | Chars | UTF-8 bytes | Est. tokens |",
    "| --- | ---: | ---: | ---: |",
  );
  for (const tool of g.direct.topTools) {
    lines.push(`| ${tool.name} | ${tool.chars} | ${tool.utf8Bytes} | ${tool.estimatedTokens} |`);
  }
  return `${lines.join("\n")}\n`;
}
