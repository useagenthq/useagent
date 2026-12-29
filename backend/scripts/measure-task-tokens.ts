import {
  MAX_TASK_LIMIT,
  measureTaskTokenUsage,
  type MeasureTaskTokenUsageOptions,
  type TaskTokenUsageReport,
} from "../src/runs/token-usage";

export interface MeasureTaskTokensCliOptions extends MeasureTaskTokenUsageOptions {
  readonly json: boolean;
  readonly help: boolean;
}

const HELP_TEXT = [
  "Usage: bun run scripts/measure-task-tokens.ts [options]",
  "",
  "Measure per-task (per-thread) token usage and settled cost from Postgres.",
  "",
  "Options:",
  "  --json              Output JSON report",
  `  --limit N           Max threads to inspect (1-${MAX_TASK_LIMIT}, default 50)`,
  "  --since-hours N     Only include runs created within the last N hours",
  "  --org ID            Restrict to one organization id",
  "  --thread ID         Inspect one specific thread id",
  "  --engine ID         Restrict to one engine id",
  "  -h, --help          Show this help text",
].join("\n");

function requireValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (!value || value.startsWith("-")) {
    throw new Error(`${flag} requires a value`);
  }
  return value;
}

export function parseMeasureTaskTokensArgs(argv: readonly string[]): MeasureTaskTokensCliOptions {
  let json = false;
  let help = false;
  let limit: number | undefined;
  let sinceHours: number | undefined;
  let orgId: string | undefined;
  let threadId: string | undefined;
  let engine: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--limit") {
      const raw = requireValue(argv, i, arg);
      i += 1;
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_TASK_LIMIT) {
        throw new Error(`--limit must be an integer between 1 and ${MAX_TASK_LIMIT}`);
      }
      limit = parsed;
    } else if (arg === "--since-hours") {
      const raw = requireValue(argv, i, arg);
      i += 1;
      const parsed = Number(raw);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new Error("--since-hours must be a positive number");
      }
      sinceHours = parsed;
    } else if (arg === "--org") {
      orgId = requireValue(argv, i, arg);
      i += 1;
    } else if (arg === "--thread") {
      threadId = requireValue(argv, i, arg);
      i += 1;
    } else if (arg === "--engine") {
      engine = requireValue(argv, i, arg);
      i += 1;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return { json, help, limit, sinceHours, orgId, threadId, engine };
}

const fmtInt = (n: number): string => Math.round(n).toLocaleString("en-US");
const fmtPct = (n: number | null): string => (n === null ? "n/a" : `${(n * 100).toFixed(1)}%`);
const fmtUsd = (n: number | null): string => (n === null ? "n/a" : `$${n.toFixed(4)}`);

export function formatTaskTokenUsageReport(report: TaskTokenUsageReport): string {
  const { cohort, tasks } = report;
  const lines = [
    "# Task Token Usage Report",
    "",
    `- Threads: ${fmtInt(cohort.threadCount)} (runs: ${fmtInt(cohort.totalRuns)}, snapshot-only: ${fmtInt(cohort.snapshotOnlyRuns)})`,
    `- Total tokens: ${fmtInt(cohort.totalTokens)} (input: ${fmtInt(cohort.inputTokens)}, output: ${fmtInt(cohort.outputTokens)}, cache read: ${fmtInt(cohort.cacheReadTokens)}, cache write: ${fmtInt(cohort.cacheWriteTokens)}, reasoning: ${fmtInt(cohort.reasoningTokens)})`,
    `- Per task: median ${fmtInt(cohort.medianTokensPerTask)} tokens, p95 ${fmtInt(cohort.p95TokensPerTask)} tokens, avg/run ${fmtInt(cohort.avgTokensPerRun)} tokens`,
    `- Cache hit rate: ${fmtPct(cohort.cacheHitRate)} | Settled cost: ${fmtUsd(cohort.totalCostUsd)}`,
  ];

  if (tasks.length > 0) {
    lines.push(
      "",
      "| Thread | Runs | Engines | Total | Input | Output | Cache Read | Hit Rate | Cost |",
      "| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    );
    for (const task of tasks) {
      lines.push(
        `| ${task.threadId} | ${task.runCount} | ${task.engines.join(",")} | ${fmtInt(task.totalTokens)} | ${fmtInt(task.inputTokens)} | ${fmtInt(task.outputTokens)} | ${fmtInt(task.cacheReadTokens)} | ${fmtPct(task.cacheHitRate)} | ${fmtUsd(task.settledCostUsd)} |`,
      );
    }
  }
  return lines.join("\n");
}

if (import.meta.main) {
  const parsed = parseMeasureTaskTokensArgs(process.argv.slice(2));
  if (parsed.help) {
    console.log(HELP_TEXT);
    process.exit(0);
  }
  const report = await measureTaskTokenUsage({
    limit: parsed.limit,
    sinceHours: parsed.sinceHours,
    orgId: parsed.orgId,
    threadId: parsed.threadId,
    engine: parsed.engine,
  });
  console.log(parsed.json ? JSON.stringify(report, null, 2) : formatTaskTokenUsageReport(report));
  process.exit(0);
}
