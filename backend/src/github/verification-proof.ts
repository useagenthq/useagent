import { asc, and, eq } from "drizzle-orm";
import { toArtifactDescriptor, type ArtifactRecord } from "../artifacts/repo";
import { db } from "../db/client";
import { artifacts, steps } from "../db/schema";
import { loadInjectedSecretRedactionValues } from "../secrets/inject";
import { createSecretRedactor, type SecretRedactor } from "../secrets/redact";
import type {
  VerificationCheckStatus,
  VerificationCommandProof,
  VerificationMediaKind,
  VerificationMediaProof,
  VerificationMissingUiEvidence,
  VerificationOverallStatus,
  VerificationProof,
  VerificationScreenshotViewport,
  VerificationUiProof,
} from "./verification-proof-types";

const MAX_COMMAND_CHARS = 500;
const MAX_OUTPUT_CHARS = 4_000;
const MAX_COMMANDS_IN_PROOF = 20;

const UI_FILE_EXTENSIONS = new Set([
  ".tsx",
  ".jsx",
  ".css",
  ".scss",
  ".sass",
  ".less",
  ".html",
  ".htm",
  ".vue",
  ".svelte",
  ".astro",
]);

const UI_DIRECTORY_PREFIXES = [
  "frontend/",
  "web/",
  "ui/",
  "client/",
  "app/",
  "pages/",
  "components/",
  "styles/",
  "src/app/",
  "src/pages/",
  "src/components/",
  "src/views/",
  "src/styles/",
];

const TEST_OR_TEST_HELPER_RE = /(?:^|\/)(?:__tests__|__mocks__|test|tests)\/|\.(?:test|spec)\.[^/]+$/i;

const VERIFICATION_COMMAND_PATTERNS: readonly RegExp[] = [
  /\bbun\s+(?:test|run\s+(?:test|typecheck|lint|build|check|verify|e2e))\b/i,
  /\b(?:npm|pnpm|yarn)\s+(?:test|run\s+(?:test|typecheck|lint|build|check|verify|e2e))\b/i,
  /\b(?:vitest|jest|mocha|ava|tap|playwright|cypress|pytest|unittest|rspec|phpunit|karma)\b/i,
  /\b(?:tsc|biome|eslint|prettier|stylelint|ruff|mypy|flake8|pylint|rubocop|golangci-lint|clippy)\b/i,
  /\b(?:cargo|go|dotnet|mvn|gradle|gradlew|mix|elixir|zig|swift|flutter|dart)\s+(?:test|check|build|clippy|vet)\b/i,
  /\bmake\s+(?:test|check|lint|verify|build)\b/i,
  /\b(?:python3?|node)\s+.*\btest\b/i,
];

const MOBILE_VIEWPORT_RE = /(?:^|[-_./\s])(mobile|phone|iphone|android|narrow|375|390|414|360)(?:$|[-_./\s])/i;
const DESKTOP_VIEWPORT_RE = /(?:^|[-_./\s])(desktop|wide|laptop|browser|1280|1440|1920|1366)(?:$|[-_./\s])/i;

export interface VerificationStepInput {
  readonly id: string;
  readonly runId: string;
  readonly idx: number;
  readonly kind: string;
  readonly label: string;
  readonly codeJson: string | null;
  readonly createdAt: Date | string;
}

export type VerificationArtifactInput = Pick<
  ArtifactRecord,
  | "id"
  | "orgId"
  | "runId"
  | "threadId"
  | "name"
  | "sourcePath"
  | "contentType"
  | "sizeBytes"
  | "sha256"
  | "createdAt"
  | "previewStorageKey"
  | "workpieceKind"
  | "workpieceRevision"
  | "storageKey"
  | "userId"
  | "workpieceState"
>;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function toIso(value: Date | string): string {
  if (value instanceof Date) return value.toISOString();
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : value;
}

export function isUiFilePath(filePath: string): boolean {
  const normalized = filePath.replaceAll("\\", "/").replace(/^\.\//u, "");
  if (!normalized || TEST_OR_TEST_HELPER_RE.test(normalized)) return false;
  const lower = normalized.toLowerCase();
  const dotIdx = lower.lastIndexOf(".");
  if (dotIdx !== -1 && UI_FILE_EXTENSIONS.has(lower.slice(dotIdx))) {
    return true;
  }
  return UI_DIRECTORY_PREFIXES.some(
    (prefix) => lower.startsWith(prefix) && /\.(?:ts|js|mjs|cjs|svg)$/i.test(lower),
  );
}

export function detectChangedUiFiles(changedFiles: readonly string[]): string[] {
  return [...new Set(changedFiles.filter(isUiFilePath))].sort();
}

export function isVerificationCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  return VERIFICATION_COMMAND_PATTERNS.some((pattern) => pattern.test(trimmed));
}

function boundAndRedactText(
  value: string,
  redactor: SecretRedactor,
  maxChars: number,
): { readonly text: string; readonly truncated: boolean } {
  const redacted = redactor.text(value);
  if (redacted.length <= maxChars) {
    return { text: redacted, truncated: false };
  }
  return {
    text: redacted.slice(0, maxChars),
    truncated: true,
  };
}

function extractOutputText(code: Record<string, unknown>): string {
  const result = asRecord(code.result);
  const direct = asString(code.output) ?? asString(result?.output);
  if (direct !== null) return direct;
  const stdout = asString(code.stdout) ?? asString(result?.stdout) ?? "";
  const stderr = asString(code.stderr) ?? asString(result?.stderr) ?? "";
  if (stdout && stderr) return `${stdout}\n${stderr}`;
  return stdout || stderr;
}

function extractCommandString(step: VerificationStepInput, code: Record<string, unknown>): string {
  const input = asRecord(code.input);
  const direct =
    asString(input?.command) ??
    asString(input?.cmd) ??
    asString(code.command) ??
    asString(code.cmd);
  if (direct && direct.trim()) return direct.trim();
  if (step.kind === "command" && step.label.trim()) return step.label.trim();
  return "";
}

function extractExitCode(code: Record<string, unknown>): number | null {
  const result = asRecord(code.result);
  return (
    asNumber(code.exit_code) ??
    asNumber(code.exitCode) ??
    asNumber(result?.exit_code) ??
    asNumber(result?.exitCode)
  );
}

function extractDurationMs(code: Record<string, unknown>): number | null {
  const result = asRecord(code.result);
  return (
    asNumber(code.duration_ms) ??
    asNumber(code.durationMs) ??
    asNumber(result?.duration_ms) ??
    asNumber(result?.durationMs)
  );
}

function deriveCheckStatus(
  code: Record<string, unknown>,
  exitCode: number | null,
): VerificationCheckStatus {
  const result = asRecord(code.result);
  const statusStr = (asString(code.status) ?? asString(result?.status) ?? "").toLowerCase();
  const hasErrorFlag =
    code.error === true ||
    code.isError === true ||
    result?.error === true ||
    result?.isError === true;
  if (
    hasErrorFlag ||
    statusStr === "failed" ||
    statusStr === "error" ||
    (exitCode !== null && exitCode !== 0)
  ) {
    return "failed";
  }
  if (exitCode === 0) {
    return "passed";
  }
  return "incomplete";
}

/** Extract bounded, secret-redacted verification command proofs from recorded run steps. */
export function extractCommandProofsFromSteps(
  stepRows: readonly VerificationStepInput[],
  runId: string,
  redactor: SecretRedactor,
  options: { readonly includeAllCommands?: boolean } = {},
): VerificationCommandProof[] {
  const proofs: VerificationCommandProof[] = [];
  const ordered = [...stepRows]
    .filter((step) => step.runId === runId)
    .sort((a, b) => a.idx - b.idx);

  for (const step of ordered) {
    if (proofs.length >= MAX_COMMANDS_IN_PROOF) break;
    if (!step.codeJson) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(step.codeJson);
    } catch {
      continue;
    }
    const code = asRecord(parsed);
    if (!code) continue;

    const rawCommand = extractCommandString(step, code);
    if (!rawCommand) continue;
    if (!options.includeAllCommands && !isVerificationCommand(rawCommand)) continue;

    const exitCode = extractExitCode(code);
    const status = deriveCheckStatus(code, exitCode);
    const rawOutput = extractOutputText(code);
    const safeCommand = boundAndRedactText(rawCommand, redactor, MAX_COMMAND_CHARS).text;
    const safeOutput = boundAndRedactText(rawOutput, redactor, MAX_OUTPUT_CHARS);

    proofs.push({
      id: step.id,
      command: safeCommand,
      status,
      exitCode,
      output: safeOutput.text,
      outputTruncated: safeOutput.truncated,
      executedAt: toIso(step.createdAt),
      durationMs: extractDurationMs(code),
    });
  }

  return proofs;
}

export function classifyMediaArtifact(artifact: {
  readonly name: string;
  readonly sourcePath: string;
  readonly contentType: string;
}): { readonly kind: VerificationMediaKind; readonly viewport: VerificationScreenshotViewport | null } | null {
  const contentType = artifact.contentType.toLowerCase();
  if (contentType.startsWith("video/")) {
    return { kind: "recording", viewport: null };
  }
  if (!contentType.startsWith("image/")) {
    return null;
  }
  const probe = `${artifact.name} ${artifact.sourcePath}`;
  if (MOBILE_VIEWPORT_RE.test(probe)) {
    return { kind: "screenshot", viewport: "mobile" };
  }
  if (DESKTOP_VIEWPORT_RE.test(probe)) {
    return { kind: "screenshot", viewport: "desktop" };
  }
  return null;
}

function toMediaProof(
  artifact: VerificationArtifactInput,
  kind: VerificationMediaKind,
  viewport: VerificationScreenshotViewport | null,
  redactor: SecretRedactor,
): VerificationMediaProof {
  const descriptor = toArtifactDescriptor(artifact);
  return {
    artifactId: descriptor.id,
    runId: descriptor.run_id,
    threadId: descriptor.thread_id,
    name: redactor.text(descriptor.name),
    contentType: descriptor.content_type,
    sizeBytes: descriptor.size_bytes,
    sha256: descriptor.sha256,
    previewUrl: descriptor.preview_url,
    downloadUrl: descriptor.download_url,
    kind,
    viewport,
    createdAt: descriptor.created_at,
  };
}

function assembleUiProof(input: {
  readonly orgId: string;
  readonly runId: string;
  readonly threadId: string;
  readonly changedFiles: readonly string[];
  readonly artifacts: readonly VerificationArtifactInput[];
  readonly redactor: SecretRedactor;
}): VerificationUiProof {
  const changedUiFiles = detectChangedUiFiles(input.changedFiles);
  const required = changedUiFiles.length > 0;

  const desktopScreenshots: VerificationMediaProof[] = [];
  const mobileScreenshots: VerificationMediaProof[] = [];
  const recordings: VerificationMediaProof[] = [];

  // Strict run + thread + org isolation: never attach artifacts from other runs or threads.
  const scopedArtifacts = input.artifacts.filter(
    (artifact) =>
      artifact.orgId === input.orgId &&
      artifact.runId === input.runId &&
      artifact.threadId === input.threadId,
  );

  for (const artifact of scopedArtifacts) {
    const classified = classifyMediaArtifact(artifact);
    if (!classified) continue;
    const entry = toMediaProof(artifact, classified.kind, classified.viewport, input.redactor);
    if (classified.kind === "recording") {
      recordings.push(entry);
    } else if (classified.viewport === "desktop") {
      desktopScreenshots.push(entry);
    } else if (classified.viewport === "mobile") {
      mobileScreenshots.push(entry);
    }
  }

  const missing: VerificationMissingUiEvidence[] = [];
  if (required && recordings.length === 0) {
    if (desktopScreenshots.length === 0) missing.push("desktop_screenshot");
    if (mobileScreenshots.length === 0) missing.push("mobile_screenshot");
  }

  return {
    required,
    changedUiFiles,
    desktopScreenshots,
    mobileScreenshots,
    recordings,
    missing,
  };
}

function deriveOverallStatus(
  commands: readonly VerificationCommandProof[],
  ui: VerificationUiProof,
): VerificationOverallStatus {
  if (commands.some((cmd) => cmd.status === "failed")) {
    return "failed";
  }
  if (commands.length === 0) {
    return "incomplete";
  }
  if (commands.some((cmd) => cmd.status === "incomplete")) {
    return "incomplete";
  }
  if (ui.required && ui.missing.length > 0 && ui.recordings.length === 0) {
    return "incomplete";
  }
  return "passed";
}

/** Pure verification proof assembler. Redacts secrets via `backend/src/secrets/redact.ts`,
 * scopes strictly to the target run/thread, and never marks a failed check as passed. */
export function assembleVerificationProof(input: {
  readonly orgId: string;
  readonly runId: string;
  readonly threadId: string;
  readonly steps: readonly VerificationStepInput[];
  readonly artifacts: readonly VerificationArtifactInput[];
  readonly changedFiles: readonly string[];
  readonly secretValues?: readonly string[];
  readonly now?: Date;
  readonly includeAllCommands?: boolean;
}): VerificationProof {
  const redactor = createSecretRedactor(input.secretValues ?? []);
  const commands = extractCommandProofsFromSteps(
    input.steps,
    input.runId,
    redactor,
    { includeAllCommands: input.includeAllCommands },
  );
  const ui = assembleUiProof({
    orgId: input.orgId,
    runId: input.runId,
    threadId: input.threadId,
    changedFiles: input.changedFiles,
    artifacts: input.artifacts,
    redactor,
  });

  return {
    version: 1,
    runId: input.runId,
    threadId: input.threadId,
    status: deriveOverallStatus(commands, ui),
    generatedAt: (input.now ?? new Date()).toISOString(),
    commands,
    ui,
  };
}

/** Collect a run's durable verification proof from Postgres (steps + published artifacts). */
export async function collectRunVerificationProof(input: {
  readonly orgId: string;
  readonly runId: string;
  readonly threadId: string;
  readonly changedFiles: readonly string[];
}): Promise<VerificationProof> {
  const [stepRows, artifactRows, secretValues] = await Promise.all([
    db
      .select({
        id: steps.id,
        runId: steps.runId,
        idx: steps.idx,
        kind: steps.kind,
        label: steps.label,
        codeJson: steps.codeJson,
        createdAt: steps.createdAt,
      })
      .from(steps)
      .where(eq(steps.runId, input.runId))
      .orderBy(asc(steps.idx)),
    db
      .select()
      .from(artifacts)
      .where(
        and(
          eq(artifacts.orgId, input.orgId),
          eq(artifacts.runId, input.runId),
          eq(artifacts.threadId, input.threadId),
        ),
      )
      .orderBy(asc(artifacts.createdAt)),
    loadInjectedSecretRedactionValues(input.orgId).catch(() => [] as string[]),
  ]);

  return assembleVerificationProof({
    orgId: input.orgId,
    runId: input.runId,
    threadId: input.threadId,
    steps: stepRows,
    artifacts: artifactRows,
    changedFiles: input.changedFiles,
    secretValues,
  });
}
