import type {
  VerificationCheckStatus,
  VerificationCommandProof,
  VerificationMediaProof,
  VerificationOverallStatus,
  VerificationProof,
} from "./verification-proof-types";

export const VERIFICATION_PROOF_START_MARKER = "<!-- useagent:verification-proof:start -->";
export const VERIFICATION_PROOF_END_MARKER = "<!-- useagent:verification-proof:end -->";

const MAX_PR_BODY_CHARS = 65_000;
const MAX_FORMATTED_OUTPUT_CHARS = 3_500;

export interface FormatVerificationProofOptions {
  /** Optional public origin (e.g. https://app.useagent.dev) prepended to relative artifact URLs. */
  readonly publicBaseUrl?: string | null;
}

function statusBadge(status: VerificationCheckStatus | VerificationOverallStatus): string {
  if (status === "passed") return "PASS";
  if (status === "failed") return "FAIL";
  return "INCOMPLETE";
}

function overallStatusLabel(status: VerificationOverallStatus): string {
  if (status === "passed") return "Passed";
  if (status === "failed") return "Failed";
  return "Incomplete";
}

function escapeInlineCode(value: string): string {
  const cleaned = value.replace(/\r?\n/g, " ").trim();
  const longestRun = Math.max(0, ...[...cleaned.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = "`".repeat(longestRun + 1);
  const pad = cleaned.startsWith("`") || cleaned.endsWith("`") ? " " : "";
  return `${fence}${pad}${cleaned}${pad}${fence}`;
}

function escapeTableCell(value: string): string {
  return value.replaceAll("|", "\\|").replace(/\r?\n/g, " ");
}

function fencedBlock(content: string): string {
  const longestRun = Math.max(2, ...[...content.matchAll(/`{3,}/g)].map((m) => m[0].length));
  const fence = "`".repeat(longestRun + 1);
  return `${fence}text\n${content}\n${fence}`;
}

function stripAnsiEscapeCodes(value: string): string {
  return value
    .replace(
      /\u001B\[[0-?]*[ -/]*[@-~]|\u009B[0-?]*[ -/]*[@-~]|\u001B\](?:[^\u0007\u001B]|\u001B(?!\\))*(?:\u0007|\u001B\\)|\u001B[@-_]/gu,
      "",
    )
    .replace(/\u001B$/u, "");
}

function formatDuration(durationMs: number | null): string {
  if (durationMs === null || !Number.isFinite(durationMs) || durationMs < 0) return "-";
  if (durationMs < 1_000) return `${Math.round(durationMs)}ms`;
  return `${(durationMs / 1_000).toFixed(2)}s`;
}

function resolveMediaUrl(previewUrl: string, publicBaseUrl?: string | null): string {
  const trimmedBase = publicBaseUrl?.trim().replace(/\/+$/u, "") ?? "";
  if (!trimmedBase) return previewUrl;
  if (/^https?:\/\//i.test(previewUrl)) return previewUrl;
  return `${trimmedBase}${previewUrl.startsWith("/") ? "" : "/"}${previewUrl}`;
}

function formatCommandDetails(command: VerificationCommandProof): string {
  const outputText = stripAnsiEscapeCodes(command.output).trim();
  const bounded =
    outputText.length > MAX_FORMATTED_OUTPUT_CHARS
      ? `${outputText.slice(0, MAX_FORMATTED_OUTPUT_CHARS)}\n... [output truncated]`
      : outputText || "(no output)";
  const exitLabel = command.exitCode === null ? "exit code unknown" : `exit ${command.exitCode}`;
  const summaryLabel = `[${statusBadge(command.status)}] ${escapeInlineCode(command.command)} (${exitLabel})`;
  const truncatedNote = command.outputTruncated ? "\n\n_Output was truncated for brevity._" : "";
  return [
    "<details>",
    `<summary>${summaryLabel}</summary>`,
    "",
    fencedBlock(bounded),
    truncatedNote,
    "</details>",
  ]
    .filter((line) => line !== "")
    .join("\n");
}

function formatScreenshotEntry(
  item: VerificationMediaProof,
  viewportLabel: string,
  publicBaseUrl?: string | null,
): string {
  const url = resolveMediaUrl(item.previewUrl, publicBaseUrl);
  const safeAlt = `${viewportLabel} screenshot: ${item.name.replaceAll("[", "(").replaceAll("]", ")")}`;
  return [
    `- **${viewportLabel}** (${item.name}, sha256 \`${item.sha256.slice(0, 12)}\`): [View artifact](${url})`,
    `  ![${safeAlt}](${url})`,
  ].join("\n");
}

function formatRecordingEntry(
  item: VerificationMediaProof,
  publicBaseUrl?: string | null,
): string {
  const url = resolveMediaUrl(item.previewUrl, publicBaseUrl);
  return `- **Screen recording** (${item.name}, sha256 \`${item.sha256.slice(0, 12)}\`): [View recording](${url})`;
}

function truncateVerificationProof(proof: string, maxChars: number): string {
  if (proof.length <= maxChars) return proof;

  const notice = "_[Verification proof truncated to fit PR limit]_";
  const minimal = `${VERIFICATION_PROOF_START_MARKER}\n\n${notice}\n${VERIFICATION_PROOF_END_MARKER}`;
  if (maxChars < minimal.length) return "";

  const contentStart = proof.startsWith(VERIFICATION_PROOF_START_MARKER)
    ? VERIFICATION_PROOF_START_MARKER.length
    : 0;
  const contentEnd = proof.lastIndexOf(VERIFICATION_PROOF_END_MARKER);
  const content =
    contentEnd >= contentStart
      ? proof.slice(contentStart, contentEnd).trim()
      : proof.slice(contentStart).trim();
  const contentBudget = maxChars - minimal.length - 1;
  if (contentBudget <= 0 || !content) return minimal;

  const boundedContent = content.slice(0, contentBudget).trimEnd();
  return boundedContent
    ? `${VERIFICATION_PROOF_START_MARKER}\n${boundedContent}\n\n${notice}\n${VERIFICATION_PROOF_END_MARKER}`
    : minimal;
}

/** Render a VerificationProof into a delimited Markdown block suitable for
 * appending or replacing in a GitHub pull request description. */
export function formatVerificationProofMarkdown(
  proof: VerificationProof,
  options: FormatVerificationProofOptions = {},
): string {
  const lines: string[] = [
    VERIFICATION_PROOF_START_MARKER,
    `## Verification Proof (${overallStatusLabel(proof.status)})`,
    "",
    `Run \`${proof.runId}\` | Generated ${proof.generatedAt}`,
    "",
  ];

  if (proof.commands.length === 0) {
    lines.push("### Test & Verification Commands", "");
    lines.push("No test or verification commands were recorded for this run.", "");
  } else {
    lines.push("### Test & Verification Commands", "");
    lines.push("| Status | Command | Exit Code | Duration | Executed At |");
    lines.push("| --- | --- | --- | --- | --- |");
    for (const cmd of proof.commands) {
      const exitStr = cmd.exitCode === null ? "unknown" : String(cmd.exitCode);
      lines.push(
        `| **${statusBadge(cmd.status)}** | ${escapeTableCell(escapeInlineCode(cmd.command))} | ${exitStr} | ${formatDuration(cmd.durationMs)} | ${cmd.executedAt} |`,
      );
    }
    lines.push("");
    for (const cmd of proof.commands) {
      lines.push(formatCommandDetails(cmd), "");
    }
  }

  const hasUiMedia =
    proof.ui.desktopScreenshots.length > 0 ||
    proof.ui.mobileScreenshots.length > 0 ||
    proof.ui.recordings.length > 0;

  if (proof.ui.required || hasUiMedia) {
    lines.push("### UI Verification", "");
    if (proof.ui.changedUiFiles.length > 0) {
      const previewFiles = proof.ui.changedUiFiles.slice(0, 10).map((f) => `\`${f}\``).join(", ");
      const remainder =
        proof.ui.changedUiFiles.length > 10
          ? ` (+${proof.ui.changedUiFiles.length - 10} more)`
          : "";
      lines.push(`Changed UI files: ${previewFiles}${remainder}`, "");
    }

    for (const item of proof.ui.desktopScreenshots) {
      lines.push(formatScreenshotEntry(item, "Desktop", options.publicBaseUrl));
    }
    for (const item of proof.ui.mobileScreenshots) {
      lines.push(formatScreenshotEntry(item, "Mobile (phone width)", options.publicBaseUrl));
    }
    for (const item of proof.ui.recordings) {
      lines.push(formatRecordingEntry(item, options.publicBaseUrl));
    }

    if (proof.ui.missing.length > 0) {
      const missingLabels = proof.ui.missing.map((item) =>
        item === "desktop_screenshot" ? "desktop screenshot" : "mobile (phone width) screenshot",
      );
      lines.push("", `Missing UI verification evidence: ${missingLabels.join(", ")}.`);
    }
    lines.push("");
  }

  lines.push(VERIFICATION_PROOF_END_MARKER);
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** Insert or replace the delimited verification proof block inside a pull
 * request description while preserving all user-authored content outside the
 * markers and preventing duplicate proof sections. */
export function upsertVerificationProofInPullRequestBody(
  existingBody: string,
  proofMarkdown: string,
): string {
  const normalizedProof = proofMarkdown.trim();
  const body = existingBody.trimEnd();
  const startIdx = body.indexOf(VERIFICATION_PROOF_START_MARKER);
  const endIdx = body.lastIndexOf(VERIFICATION_PROOF_END_MARKER);

  let before: string;
  let after: string;
  if (startIdx !== -1 && endIdx !== -1 && endIdx >= startIdx) {
    before = body.slice(0, startIdx).trimEnd();
    after = body.slice(endIdx + VERIFICATION_PROOF_END_MARKER.length).trimStart();
  } else if (body.trim().length === 0) {
    before = "";
    after = "";
  } else {
    before = body;
    after = "";
  }

  const surroundingChars = before.length + after.length;
  const separatorCount = Number(before.length > 0) + Number(after.length > 0);
  const proofBudget =
    MAX_PR_BODY_CHARS - surroundingChars - separatorCount * "\n\n".length;
  const boundedProof = truncateVerificationProof(normalizedProof, proofBudget);
  return [before, boundedProof, after].filter((part) => part.length > 0).join("\n\n");
}
