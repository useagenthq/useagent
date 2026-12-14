export type VerificationCheckStatus = "passed" | "failed" | "incomplete";
export type VerificationOverallStatus = "passed" | "failed" | "incomplete";

export interface VerificationCommandProof {
  readonly id: string;
  readonly command: string;
  readonly status: VerificationCheckStatus;
  readonly exitCode: number | null;
  readonly output: string;
  readonly outputTruncated: boolean;
  readonly executedAt: string;
  readonly durationMs: number | null;
}

export type VerificationScreenshotViewport = "desktop" | "mobile";
export type VerificationMediaKind = "screenshot" | "recording";
export type VerificationMissingUiEvidence = "desktop_screenshot" | "mobile_screenshot";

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
  readonly status: VerificationOverallStatus;
  readonly generatedAt: string;
  readonly commands: readonly VerificationCommandProof[];
  readonly ui: VerificationUiProof;
}

export interface ThreadVerificationProofRecord {
  readonly id: string;
  readonly run_id: string;
  readonly thread_id: string;
  readonly repository: string;
  readonly head_branch: string;
  readonly target_branch: string;
  readonly pull_request_number: number | null;
  readonly pull_request_url: string | null;
  readonly pull_request_title: string;
  readonly state: string;
  readonly published_at: string | null;
  readonly proof: VerificationProof;
}
