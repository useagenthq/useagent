/**
 * Offline context-injection baseline measurement CLI.
 *
 * Measures exact prompt sections produced by `composeTurnPrompt` across
 * canonical scenarios plus direct vs compact gateway tool schemas.
 *
 * Usage: bun run measure:tokens -- [--json] [-h|--help]
 */
import {
  formatContextBaselineJson,
  formatContextBaselineMarkdown,
  measureContextBaseline,
} from "../src/engines/context-baseline";

export interface MeasureTokensArgs {
  readonly help: boolean;
  readonly json: boolean;
}

export const USAGE = [
  "Usage: bun run measure:tokens -- [options]",
  "",
  "Options:",
  "  --json       Print structured JSON instead of Markdown tables.",
  "  -h, --help   Show this help text.",
].join("\n");

export function parseMeasureTokensArgs(argv: readonly string[]): MeasureTokensArgs {
  let help = false;
  let json = false;

  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--json") {
      json = true;
    } else {
      throw new Error(`unknown option: ${arg}`);
    }
  }

  return { help, json };
}

if (import.meta.main) {
  let parsed: MeasureTokensArgs;
  try {
    parsed = parseMeasureTokensArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`measure-tokens: ${error instanceof Error ? error.message : String(error)}`);
    console.error(USAGE);
    process.exit(2);
  }

  if (parsed.help) {
    console.log(USAGE);
    process.exit(0);
  }

  const baseline = measureContextBaseline();
  process.stdout.write(
    parsed.json ? formatContextBaselineJson(baseline) : formatContextBaselineMarkdown(baseline),
  );
}
