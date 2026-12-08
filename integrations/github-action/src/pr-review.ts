import { createHash } from "node:crypto";
import type {
  GitHubClient,
  GitHubPullRequestFile,
  GitHubPullRequestReview,
  GitHubPullRequestReviewComment,
  GitHubReviewCommentDraft,
} from "./github-api";
import { isBotAuthor } from "./github-api";
import { COMMENT_LIMIT } from "./helpers";
import {
  asNonEmptyString,
  asObject,
  asPositiveInteger,
  redactSensitiveText,
  type ValidatedSameRepoPullRequest,
} from "./security";

export const DEFAULT_MAX_REVIEW_FINDINGS = 10;
export const MAX_ALLOWED_REVIEW_FINDINGS = 50;
export const MAX_DIFF_FILES = 50;
export const MAX_DIFF_CHARS = 30_000;

export const PR_REVIEW_MARKER_PREFIX = "<!-- useagent-pr-review:";

export function reviewShaMarker(headSha: string): string {
  return `${PR_REVIEW_MARKER_PREFIX}sha=${headSha} -->`;
}

export function findingFingerprint(path: string, line: number, title: string, body: string): string {
  const normalized = `${path.trim().toLowerCase()}:${line}:${title.trim().toLowerCase()}:${body.trim().toLowerCase().slice(0, 160)}`;
  return createHash("sha256").update(normalized).digest("hex").slice(0, 16);
}

export function findingMarker(fingerprint: string): string {
  return `<!-- useagent-finding:${fingerprint} -->`;
}

export function isCommitAlreadyReviewed(
  headSha: string,
  reviews: readonly GitHubPullRequestReview[],
  comments: readonly GitHubPullRequestReviewComment[],
): boolean {
  const exactMarker = reviewShaMarker(headSha);
  for (const review of reviews) {
    if (!isBotAuthor(review.user)) continue;
    const body = review.body ?? "";
    if (body.includes(exactMarker)) return true;
    if (review.commit_id === headSha && body.includes(PR_REVIEW_MARKER_PREFIX)) return true;
  }
  for (const comment of comments) {
    if (isBotAuthor(comment.user) && comment.body.includes(exactMarker)) return true;
  }
  return false;
}

/** Parse right-side (new file) line numbers present in a unified diff patch. */
export function parsePatchValidLines(patch: string): Set<number> {
  const validLines = new Set<number>();
  let currentLine = 0;
  let inHunk = false;

  for (const line of patch.split("\n")) {
    const hunkHeader = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunkHeader) {
      currentLine = Number(hunkHeader[1]);
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("+")) {
      validLines.add(currentLine);
      currentLine += 1;
    } else if (line.startsWith("-")) {
      // Deletion only advances old file line numbers.
    } else if (line.startsWith("\\")) {
      // "\ No newline at end of file" does not advance line numbers.
    } else {
      validLines.add(currentLine);
      currentLine += 1;
    }
  }
  return validLines;
}

export interface ReviewFinding {
  readonly severity: "high";
  readonly path: string;
  readonly line: number;
  readonly title: string;
  readonly body: string;
  readonly fingerprint: string;
}

function normalizePath(rawPath: string): string | null {
  const trimmed = rawPath.trim().replace(/^\/+/, "").replace(/^\.\//, "");
  if (!trimmed || trimmed.includes("..") || trimmed.includes("\n") || trimmed.includes("\r")) {
    return null;
  }
  return trimmed;
}

function extractJsonCandidates(answer: string): string[] {
  const candidates: string[] = [];
  const fenced = /```(?:json)?\s*\n([\s\S]*?)```/gi;
  for (let match = fenced.exec(answer); match; match = fenced.exec(answer)) {
    const content = match[1]?.trim();
    if (content) candidates.push(content);
  }
  const trimmed = answer.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    candidates.push(trimmed);
  } else {
    const firstBrace = trimmed.indexOf("{");
    const lastBrace = trimmed.lastIndexOf("}");
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
    }
  }
  return candidates;
}

function existingFingerprints(comments: readonly GitHubPullRequestReviewComment[]): {
  readonly fingerprints: Set<string>;
  readonly pathLines: Set<string>;
} {
  const fingerprints = new Set<string>();
  const pathLines = new Set<string>();
  const markerRe = /<!--\s*useagent-finding:([0-9a-f]{8,64})\s*-->/gi;
  for (const comment of comments) {
    if (!isBotAuthor(comment.user)) continue;
    for (let match = markerRe.exec(comment.body); match; match = markerRe.exec(comment.body)) {
      fingerprints.add(match[1]!.toLowerCase());
    }
    if (comment.body.includes("<!-- useagent-finding:")) {
      const line = comment.line ?? comment.original_line;
      if (typeof line === "number" && line > 0) {
        pathLines.add(`${comment.path.toLowerCase()}:${line}`);
      }
    }
  }
  return { fingerprints, pathLines };
}

export interface ParsedReview {
  readonly summary: string;
  readonly findings: readonly ReviewFinding[];
  readonly skippedCount: number;
  readonly truncatedCount: number;
}

export function parseReviewFindings(
  answer: string,
  options: {
    readonly files?: readonly GitHubPullRequestFile[];
    readonly existingComments?: readonly GitHubPullRequestReviewComment[];
    readonly maxFindings?: number;
  } = {},
): ParsedReview {
  const maxFindings = options.maxFindings ?? DEFAULT_MAX_REVIEW_FINDINGS;
  const existing = existingFingerprints(options.existingComments ?? []);

  const fileLineMap = new Map<string, Set<number> | null>();
  if (options.files && options.files.length > 0) {
    for (const file of options.files) {
      fileLineMap.set(file.filename, file.patch ? parsePatchValidLines(file.patch) : null);
    }
  }

  let parsedPayload: unknown = null;
  for (const candidate of extractJsonCandidates(answer)) {
    try {
      const value: unknown = JSON.parse(candidate);
      if (Array.isArray(value) || (value !== null && typeof value === "object")) {
        parsedPayload = value;
        break;
      }
    } catch {
      // Try next JSON candidate.
    }
  }

  if (parsedPayload === null) {
    return { summary: "", findings: [], skippedCount: 0, truncatedCount: 0 };
  }

  const rootObj = asObject(parsedPayload);
  const summary = asNonEmptyString(rootObj?.summary) ?? "";
  const rawFindings = Array.isArray(parsedPayload)
    ? parsedPayload
    : Array.isArray(rootObj?.findings)
      ? rootObj.findings
      : [];

  const accepted: ReviewFinding[] = [];
  const seenFingerprints = new Set<string>(existing.fingerprints);
  const seenPathLines = new Set<string>(existing.pathLines);
  let skippedCount = 0;
  let truncatedCount = 0;

  for (const raw of rawFindings) {
    const item = asObject(raw);
    if (!item) {
      skippedCount += 1;
      continue;
    }

    const severity = asNonEmptyString(item.severity)?.toLowerCase();
    if (severity !== "high" && severity !== "critical") {
      skippedCount += 1;
      continue;
    }

    const rawPath = asNonEmptyString(item.path) ?? asNonEmptyString(item.file);
    const path = rawPath ? normalizePath(rawPath) : null;
    const line = asPositiveInteger(item.line);
    const body =
      asNonEmptyString(item.body) ??
      asNonEmptyString(item.message) ??
      asNonEmptyString(item.description);
    const title = asNonEmptyString(item.title) ?? "High-severity issue";

    if (!path || line === null || !body) {
      skippedCount += 1;
      continue;
    }

    if (fileLineMap.size > 0) {
      if (!fileLineMap.has(path)) {
        skippedCount += 1;
        continue;
      }
      const validLines = fileLineMap.get(path);
      if (validLines && validLines.size > 0 && !validLines.has(line)) {
        skippedCount += 1;
        continue;
      }
    }

    const fingerprint = findingFingerprint(path, line, title, body);
    const pathLineKey = `${path.toLowerCase()}:${line}`;
    if (seenFingerprints.has(fingerprint) || seenPathLines.has(pathLineKey)) {
      skippedCount += 1;
      continue;
    }

    if (accepted.length >= maxFindings) {
      truncatedCount += 1;
      continue;
    }

    seenFingerprints.add(fingerprint);
    seenPathLines.add(pathLineKey);
    accepted.push({
      severity: "high",
      path,
      line,
      title,
      body,
      fingerprint,
    });
  }

  return { summary, findings: accepted, skippedCount, truncatedCount };
}

export function buildBoundedDiffContext(
  files: readonly GitHubPullRequestFile[],
  knownSecrets: readonly (string | undefined)[] = [],
): string {
  if (files.length === 0) return "No changed files metadata was returned by GitHub.";
  const sections: string[] = [];
  let totalChars = 0;
  let includedFiles = 0;

  for (const file of files.slice(0, MAX_DIFF_FILES)) {
    const header = `### ${file.filename} (${file.status}, +${file.additions}/-${file.deletions})`;
    const rawPatch = file.patch ? redactSensitiveText(file.patch, knownSecrets) : "(patch omitted)";
    const block = `${header}\n\`\`\`diff\n${rawPatch}\n\`\`\``;
    if (totalChars + block.length > MAX_DIFF_CHARS) {
      const remaining = MAX_DIFF_CHARS - totalChars;
      if (remaining > header.length + 64) {
        const snippet = rawPatch.slice(0, remaining - header.length - 48);
        sections.push(`${header}\n\`\`\`diff\n${snippet}\n... (diff truncated)\n\`\`\``);
        includedFiles += 1;
      }
      break;
    }
    sections.push(block);
    totalChars += block.length + 2;
    includedFiles += 1;
  }

  if (files.length > includedFiles) {
    sections.push(`... (${files.length - includedFiles} additional changed file(s) omitted to stay within diff limits)`);
  }
  return sections.join("\n\n");
}

export function buildPrReviewPrompt(
  repository: string,
  pr: ValidatedSameRepoPullRequest,
  files: readonly GitHubPullRequestFile[],
  maxFindings: number,
  knownSecrets: readonly (string | undefined)[] = [],
): string {
  const diffContext = buildBoundedDiffContext(files, knownSecrets);
  const prDescription = pr.body.trim()
    ? redactSensitiveText(pr.body.trim(), knownSecrets).slice(0, 4_000)
    : "(no description)";

  return [
    `Review pull request #${pr.number} in ${repository}.`,
    `Title: ${redactSensitiveText(pr.title, knownSecrets)}`,
    `Branch: ${pr.headRef} -> ${pr.baseRef}`,
    `Head commit: ${pr.headSha}`,
    "",
    "Pull request description:",
    prDescription,
    "",
    "Instructions:",
    "- Focus ONLY on high-severity findings: correctness bugs, security vulnerabilities, data loss, race conditions, broken auth or permissions, crashes, or critical logic errors.",
    "- Do NOT report style nits, formatting, low-severity suggestions, or speculative feedback.",
    `- Report at most ${maxFindings} high-severity findings.`,
    "- Every finding MUST include the exact changed file path and the exact positive right-side line number from the diff.",
    "- Do NOT modify files or push commits.",
    "- Return your result as a single JSON block using this exact schema:",
    "```json",
    "{",
    '  "summary": "One concise sentence summarizing the review.",',
    '  "findings": [',
    "    {",
    '      "severity": "high",',
    '      "path": "relative/path/to/file.ts",',
    '      "line": 42,',
    '      "title": "Short issue title",',
    '      "body": "Clear explanation of the bug and the recommended fix."',
    "    }",
    "  ]",
    "}",
    "```",
    '- If there are no high-severity findings, return `"findings": []`.',
    "",
    "Changed files and bounded diff:",
    diffContext,
  ].join("\n");
}

export function formatReviewCommentDraft(finding: ReviewFinding): GitHubReviewCommentDraft {
  const marker = findingMarker(finding.fingerprint);
  const rawBody = `**[High] ${finding.title}**\n\n${finding.body}\n\n${marker}`;
  const body = rawBody.length < COMMENT_LIMIT ? rawBody : `${rawBody.slice(0, COMMENT_LIMIT - marker.length - 32)}\n\n${marker}`;
  return {
    path: finding.path,
    line: finding.line,
    side: "RIGHT",
    body,
  };
}

export function formatReviewSummaryBody(
  pr: ValidatedSameRepoPullRequest,
  parsed: ParsedReview,
  threadUrl: string,
): string {
  const shortSha = pr.headSha.slice(0, 7);
  const marker = reviewShaMarker(pr.headSha);
  const heading =
    parsed.findings.length > 0
      ? `UseAgent found ${parsed.findings.length} high-severity issue${parsed.findings.length === 1 ? "" : "s"} in commit \`${shortSha}\`.`
      : `UseAgent reviewed commit \`${shortSha}\` and found no high-severity issues.`;
  const parts = [heading];
  if (parsed.summary) parts.push(parsed.summary);
  if (parsed.truncatedCount > 0) {
    parts.push(`Additional findings (${parsed.truncatedCount}) were omitted due to the max-review-findings limit.`);
  }
  parts.push(`Thread: ${threadUrl}`);
  parts.push(marker);
  const full = parts.join("\n\n");
  if (full.length < COMMENT_LIMIT) return full;
  return `${heading}\n\nThread: ${threadUrl}\n\n${marker}`;
}

export async function postPullRequestReview(
  github: GitHubClient,
  pr: ValidatedSameRepoPullRequest,
  parsed: ParsedReview,
  threadUrl: string,
): Promise<void> {
  const comments = parsed.findings.map(formatReviewCommentDraft);
  const body = formatReviewSummaryBody(pr, parsed, threadUrl);
  await github.createPullRequestReview(pr.number, {
    commitId: pr.headSha,
    body,
    comments,
  });
}
