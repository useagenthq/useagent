import type { SettledStatus } from "@useagent/agent-client/fleet";
import { randomUUID } from "node:crypto";

export const COMMENT_LIMIT = 65_536;

type JsonObject = Record<string, unknown>;

function object(value: unknown): JsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : null;
}

function positiveInteger(value: unknown): number | null {
  return Number.isInteger(value) && (value as number) > 0 ? (value as number) : null;
}

/** Return the issue-shaped number that accepts a GitHub comment. Pull requests use
 * the issues comment endpoint too, including pull requests in issue_comment events. */
export function commentNumberForEvent(eventName: string, payload: unknown): number | null {
  const root = object(payload);
  if (!root) return null;

  if (eventName === "issues" || eventName === "issue_comment") {
    return positiveInteger(object(root.issue)?.number);
  }
  if (eventName === "pull_request" || eventName === "pull_request_target") {
    return positiveInteger(object(root.pull_request)?.number);
  }
  return null;
}

/** Remove one leading command word, then remove surrounding whitespace. */
export function promptForRun(input: string): string {
  const withoutCommand = input.replace(/^\/useagent(?=\s|$)/i, "");
  const prompt = withoutCommand.trim();
  if (!prompt) throw new Error("The UseAgent prompt is empty.");
  return prompt;
}

/** Render a GitHub output with a random delimiter that cannot end the value early. */
export function actionOutputValue(
  name: string,
  value: string,
  delimiterCandidate: () => string = () => `useagent_${randomUUID()}`,
): string {
  let delimiter = delimiterCandidate();
  while (value.includes(delimiter)) delimiter = delimiterCandidate();
  return `${name}<<${delimiter}\n${value}\n${delimiter}\n`;
}

export function actionShouldFail(status: SettledStatus, commentFailed: boolean): boolean {
  return commentFailed || status !== "completed";
}

function statusLine(status: SettledStatus): string {
  if (status === "completed") return "UseAgent run completed.";
  if (status === "failed") return "UseAgent run failed.";
  return "The run is still going in UseAgent. Follow the thread for the result.";
}

function takeCodeUnits(value: string, count: number): string {
  let result = value.slice(0, Math.max(0, count));
  const last = result.charCodeAt(result.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) result = result.slice(0, -1);
  return result;
}

function closesFence(value: string): string {
  let open: { character: "`" | "~"; length: number } | null = null;
  for (const line of value.split("\n")) {
    if (open) {
      const escaped = open.character === "`" ? "`" : "~";
      const closing = new RegExp(`^ {0,3}${escaped}{${open.length},}[ \\t]*$`);
      if (closing.test(line)) open = null;
      continue;
    }

    const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!match) continue;
    const marker = match[1]!;
    if (marker[0] === "`" && match[2]!.includes("`")) continue;
    open = { character: marker[0] as "`" | "~", length: marker.length };
  }
  return open ? `\n${open.character.repeat(open.length)}` : "";
}

/** Render one bounded comment. The trim note is part of the same limit. */
export function commentBody(status: SettledStatus, summary: string, url: string): string {
  const trimmedSummary = summary.trim();
  const answer = trimmedSummary || (status === "timeout" ? "" : "No summary was returned.");
  const prefix = answer ? `${statusLine(status)}\n\n${answer}` : statusLine(status);
  const suffix = `\n\nThread: ${url}`;
  const full = prefix + suffix;
  if (full.length < COMMENT_LIMIT) return full;

  const note = "\n\nSummary trimmed to fit GitHub's comment limit.";
  const heading = `${statusLine(status)}\n\n`;
  const room = COMMENT_LIMIT - 1 - (heading + note + suffix).length;
  let trimmed = takeCodeUnits(answer, room);
  let fence = closesFence(trimmed);
  if (fence) {
    trimmed = takeCodeUnits(answer, room - fence.length);
    fence = closesFence(trimmed);
  }
  return `${heading}${trimmed}${fence}${note}${suffix}`;
}
