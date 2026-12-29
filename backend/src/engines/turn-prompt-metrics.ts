/**
 * Exact size and deterministic token-estimate metrics for composed turn
 * prompts. Delegates directly to `composeTurnPromptSections` so every section
 * size matches the exact text sent to engines.
 */
import type { ExecutionCapabilitySnapshot } from "@useagent/agent-harness/canonical";
import {
  composeTurnPromptSections,
  type TurnPromptContext,
  type TurnPromptSectionName,
} from "./turn-prompt";

export type { TurnPromptSectionName } from "./turn-prompt";

export interface TurnPromptSectionMeasurement {
  readonly name: TurnPromptSectionName;
  readonly chars: number;
  readonly utf8Bytes: number;
  readonly estimatedTokens: number;
}

/**
 * Exact byte/char measurements of a composed turn prompt. Each section's
 * `estimatedTokens` rounds up independently via `Math.ceil(utf8Bytes / 4)`, so
 * the sum across sections may slightly exceed `totalEstimatedTokens`.
 */
export interface TurnPromptMeasurement {
  readonly commandVerbatim: boolean;
  readonly resumed: boolean;
  readonly totalChars: number;
  readonly totalUtf8Bytes: number;
  readonly totalEstimatedTokens: number;
  readonly promptChars: number;
  readonly promptUtf8Bytes: number;
  readonly promptEstimatedTokens: number;
  readonly overheadChars: number;
  readonly overheadUtf8Bytes: number;
  readonly overheadEstimatedTokens: number;
  readonly overheadShare: number;
  readonly sections: readonly TurnPromptSectionMeasurement[];
}

/** Deterministic UTF-8 byte-based token estimate (~4 bytes per token). */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(Buffer.byteLength(text, "utf8") / 4);
}

/** Measure exact per-section sizes of the text `composeTurnPrompt` produces. */
export function measureTurnPrompt(
  ctx: TurnPromptContext,
  resumed: boolean,
  executionCapabilities: ExecutionCapabilitySnapshot,
  env: Readonly<Record<string, string | undefined>> = process.env,
): TurnPromptMeasurement {
  const composed = composeTurnPromptSections(ctx, resumed, executionCapabilities, env);
  const sections: TurnPromptSectionMeasurement[] = composed.sections
    .filter((section) => section.text.length > 0)
    .map((section) => {
      const utf8Bytes = Buffer.byteLength(section.text, "utf8");
      return {
        name: section.name,
        chars: section.text.length,
        utf8Bytes,
        estimatedTokens: estimateTextTokens(section.text),
      };
    });
  const fullText = composed.sections.map((section) => section.text).join("");
  const totalChars = fullText.length;
  const totalUtf8Bytes = Buffer.byteLength(fullText, "utf8");
  const totalEstimatedTokens = estimateTextTokens(fullText);
  const promptChars = ctx.prompt.length;
  const promptUtf8Bytes = Buffer.byteLength(ctx.prompt, "utf8");
  const promptEstimatedTokens = estimateTextTokens(ctx.prompt);
  const overheadChars = totalChars - promptChars;
  const overheadUtf8Bytes = totalUtf8Bytes - promptUtf8Bytes;
  const overheadEstimatedTokens = Math.max(0, totalEstimatedTokens - promptEstimatedTokens);
  const overheadShare = totalUtf8Bytes === 0 ? 0 : overheadUtf8Bytes / totalUtf8Bytes;
  return {
    commandVerbatim: composed.commandVerbatim,
    resumed,
    totalChars,
    totalUtf8Bytes,
    totalEstimatedTokens,
    promptChars,
    promptUtf8Bytes,
    promptEstimatedTokens,
    overheadChars,
    overheadUtf8Bytes,
    overheadEstimatedTokens,
    overheadShare,
    sections,
  };
}
