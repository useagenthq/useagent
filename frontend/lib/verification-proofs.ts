import { asRecord } from "@/components/chat/types";
import { backendFetch } from "@/lib/backend-fetch";

export type VerificationStatus = "passed" | "failed" | "incomplete";
export type VerificationScreenshotViewport = "desktop" | "mobile";
export type VerificationMediaKind = "screenshot" | "recording";
export type VerificationMissingUiEvidence = "desktop_screenshot" | "mobile_screenshot";

export interface VerificationCommandProof {
  readonly id: string;
  readonly command: string;
  readonly status: VerificationStatus;
  readonly exitCode: number | null;
  readonly output: string;
  readonly outputTruncated: boolean;
  readonly executedAt: string;
  readonly durationMs: number | null;
}

export interface VerificationMediaProof {
  readonly artifactId: string;
  readonly runId: string;
  readonly threadId: string;
  readonly name: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly previewUrl: string;
  readonly downloadUrl: string;
  readonly kind: VerificationMediaKind;
  readonly viewport: VerificationScreenshotViewport | null;
  readonly createdAt: string;
}

export interface VerificationUiProof {
  readonly required: boolean;
  readonly changedUiFiles: readonly string[];
  readonly desktopScreenshots: readonly VerificationMediaProof[];
  readonly mobileScreenshots: readonly VerificationMediaProof[];
  readonly recordings: readonly VerificationMediaProof[];
  readonly missing: readonly VerificationMissingUiEvidence[];
}

export interface VerificationProof {
  readonly version: 1;
  readonly runId: string;
  readonly threadId: string;
  readonly status: VerificationStatus;
  readonly generatedAt: string;
  readonly commands: readonly VerificationCommandProof[];
  readonly ui: VerificationUiProof;
}

export interface ThreadVerificationProof {
  readonly id: string;
  readonly runId: string;
  readonly threadId: string;
  readonly repository: string;
  readonly headBranch: string;
  readonly targetBranch: string;
  readonly pullRequestNumber: number | null;
  readonly pullRequestUrl: string | null;
  readonly pullRequestTitle: string;
  readonly state: string;
  readonly publishedAt: string | null;
  readonly proof: VerificationProof;
}

const VALID_STATUSES: ReadonlySet<string> = new Set(["passed", "failed", "incomplete"]);

function parseStatus(value: unknown): VerificationStatus | null {
  return typeof value === "string" && VALID_STATUSES.has(value)
    ? (value as VerificationStatus)
    : null;
}

function parseCommand(raw: unknown): VerificationCommandProof | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const status = parseStatus(rec.status);
  if (typeof rec.id !== "string" || typeof rec.command !== "string" || !status) return null;
  return {
    id: rec.id,
    command: rec.command,
    status,
    exitCode: typeof rec.exitCode === "number" ? rec.exitCode : null,
    output: typeof rec.output === "string" ? rec.output : "",
    outputTruncated: rec.outputTruncated === true,
    executedAt: typeof rec.executedAt === "string" ? rec.executedAt : "",
    durationMs: typeof rec.durationMs === "number" ? rec.durationMs : null,
  };
}

function parseMedia(raw: unknown): VerificationMediaProof | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  if (
    typeof rec.artifactId !== "string" ||
    typeof rec.name !== "string" ||
    typeof rec.previewUrl !== "string"
  ) {
    return null;
  }
  const kind: VerificationMediaKind = rec.kind === "recording" ? "recording" : "screenshot";
  const viewport: VerificationScreenshotViewport | null =
    rec.viewport === "desktop" || rec.viewport === "mobile" ? rec.viewport : null;
  return {
    artifactId: rec.artifactId,
    runId: typeof rec.runId === "string" ? rec.runId : "",
    threadId: typeof rec.threadId === "string" ? rec.threadId : "",
    name: rec.name,
    contentType: typeof rec.contentType === "string" ? rec.contentType : "image/png",
    sizeBytes: typeof rec.sizeBytes === "number" ? rec.sizeBytes : 0,
    sha256: typeof rec.sha256 === "string" ? rec.sha256 : "",
    previewUrl: rec.previewUrl,
    downloadUrl:
      typeof rec.downloadUrl === "string" ? rec.downloadUrl : `${rec.previewUrl}?download=1`,
    kind,
    viewport,
    createdAt: typeof rec.createdAt === "string" ? rec.createdAt : "",
  };
}

function parseProof(raw: unknown): VerificationProof | null {
  const rec = asRecord(raw);
  if (rec?.version !== 1) return null;
  const status = parseStatus(rec.status);
  if (typeof rec.runId !== "string" || typeof rec.threadId !== "string" || !status) return null;
  const commands = Array.isArray(rec.commands)
    ? rec.commands.map(parseCommand).filter((c): c is VerificationCommandProof => c !== null)
    : [];
  const uiRec = asRecord(rec.ui);
  const missing = Array.isArray(uiRec?.missing)
    ? uiRec.missing.filter(
        (m): m is VerificationMissingUiEvidence =>
          m === "desktop_screenshot" || m === "mobile_screenshot",
      )
    : [];
  const ui: VerificationUiProof = {
    required: uiRec?.required === true,
    changedUiFiles: Array.isArray(uiRec?.changedUiFiles)
      ? uiRec.changedUiFiles.filter((f): f is string => typeof f === "string")
      : [],
    desktopScreenshots: Array.isArray(uiRec?.desktopScreenshots)
      ? uiRec.desktopScreenshots
          .map(parseMedia)
          .filter((m): m is VerificationMediaProof => m !== null)
      : [],
    mobileScreenshots: Array.isArray(uiRec?.mobileScreenshots)
      ? uiRec.mobileScreenshots
          .map(parseMedia)
          .filter((m): m is VerificationMediaProof => m !== null)
      : [],
    recordings: Array.isArray(uiRec?.recordings)
      ? uiRec.recordings.map(parseMedia).filter((m): m is VerificationMediaProof => m !== null)
      : [],
    missing,
  };
  return {
    version: 1,
    runId: rec.runId,
    threadId: rec.threadId,
    status,
    generatedAt: typeof rec.generatedAt === "string" ? rec.generatedAt : "",
    commands,
    ui,
  };
}

export function parseThreadVerificationProof(raw: unknown): ThreadVerificationProof | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const proof = parseProof(rec.proof);
  if (
    !proof ||
    typeof rec.id !== "string" ||
    typeof rec.run_id !== "string" ||
    typeof rec.thread_id !== "string" ||
    typeof rec.repository !== "string"
  ) {
    return null;
  }
  return {
    id: rec.id,
    runId: rec.run_id,
    threadId: rec.thread_id,
    repository: rec.repository,
    headBranch: typeof rec.head_branch === "string" ? rec.head_branch : "",
    targetBranch: typeof rec.target_branch === "string" ? rec.target_branch : "",
    pullRequestNumber: typeof rec.pull_request_number === "number" ? rec.pull_request_number : null,
    pullRequestUrl: typeof rec.pull_request_url === "string" ? rec.pull_request_url : null,
    pullRequestTitle: typeof rec.pull_request_title === "string" ? rec.pull_request_title : "",
    state: typeof rec.state === "string" ? rec.state : "published",
    publishedAt: typeof rec.published_at === "string" ? rec.published_at : null,
    proof,
  };
}

export async function fetchThreadVerificationProofs(
  threadId: string,
  signal?: AbortSignal,
): Promise<ThreadVerificationProof[]> {
  const response = await backendFetch(
    `/api/runs/${encodeURIComponent(threadId)}/verification-proofs`,
    { cache: "no-store", signal },
  );
  if (!response.ok) return [];
  const data = asRecord(await response.json().catch(() => null));
  if (!data || !Array.isArray(data.proofs)) return [];
  return data.proofs
    .map(parseThreadVerificationProof)
    .filter((item): item is ThreadVerificationProof => item !== null);
}
