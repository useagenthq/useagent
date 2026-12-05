"use client";

// useAgent Diff surface body (NOT vendored; composes the vendored T3 grammar:
// ChangedFilesCard as the file index, DiffStatLabel for honest line stats).
//
// The per-file unified diff is recovered ONLY from what the run's own file/edit
// steps recorded in code_json (an Edit's old/new strings, a MultiEdit's edits,
// an explicit patch/diff body, a Write's full content) - never fabricated. A
// changed file whose step payload carried no patch text renders its change
// receipt + stats with an explicit "patch content not recorded" note.

import { RiArrowRightSLine } from "@remixicon/react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { stepFailed } from "@/components/chat/file-entries";
import { FileKindBadge } from "@/components/chat/tool-step-row";
import {
  type ApiStep,
  asRecord,
  deriveTrace,
  type FileChangeKind,
  isLiveStatus,
  parseFileEntries,
  parseStepCode,
} from "@/components/chat/types";
import { cx as cn } from "@/utils/cx";
import { CHANGED_FILES_AUTO_EXPAND_FILE_LIMIT, type ChangedFile } from "./changed-files";
import { ChangedFilesCard } from "./changed-files-tree";
import { CommentableHunk, ReviewBar, SentReviewCard } from "./diff-line-comments";
import {
  buildReviewMessage,
  type DiffComment,
  type DiffCommentDraft,
  type DiffCommentStatus,
  type DiffReviewTurn,
  findReviewTurn,
  type SentDiffReview,
  useDiffComments,
  useSentDiffReview,
} from "./diff-review";
import { DiffStatLabel, hasNonZeroStat } from "./diff-stat-label";

// ── Patch model (pure, exported for tests) ──────────────────────────────────

export type DiffLineTone = "add" | "del" | "context" | "meta";

export interface DiffLine {
  readonly tone: DiffLineTone;
  readonly text: string;
  /** 1-based line in the file before / after the change, set only when the
   *  recorded payload says so (a numbered @@ header, a Write's whole body). An
   *  Edit's old/new strings carry no position, so their lines stay unnumbered. */
  readonly oldLine?: number;
  readonly newLine?: number;
}

/** One contiguous recorded change (one Edit, one MultiEdit entry, one patch body). */
export type DiffHunk = readonly DiffLine[];

const str = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 ? value : null;

const toLines = (text: string): string[] => text.replace(/\n$/, "").split("\n");

const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/** Classify a recorded unified-diff (or codex apply_patch) body into toned lines.
 *  Header/hunk rows (diff/index/---/+++/@@/***) are meta; +/- prefixes are
 *  stripped into the gutter marker the row renders. A numbered @@ header
 *  numbers the rows under it; an unnumbered one (apply_patch) leaves them bare. */
export function parsePatchLines(patch: string): DiffLine[] {
  let oldLine: number | undefined;
  let newLine: number | undefined;
  const take = (tone: DiffLineTone, text: string, old: boolean, next: boolean): DiffLine => {
    const line: DiffLine = {
      tone,
      text,
      ...(old && oldLine !== undefined && { oldLine }),
      ...(next && newLine !== undefined && { newLine }),
    };
    if (old && oldLine !== undefined) oldLine += 1;
    if (next && newLine !== undefined) newLine += 1;
    return line;
  };
  return toLines(patch).map((line): DiffLine => {
    if (/^(diff |@@)/.test(line)) {
      const header = HUNK_HEADER.exec(line);
      oldLine = header ? Number(header[1]) : undefined;
      newLine = header ? Number(header[2]) : undefined;
    }
    if (/^(diff |index |--- |\+\+\+ |@@|\*\*\*)/.test(line)) return { tone: "meta", text: line };
    if (line.startsWith("+")) return take("add", line.slice(1), false, true);
    if (line.startsWith("-")) return take("del", line.slice(1), true, false);
    return take("context", line.startsWith(" ") ? line.slice(1) : line, true, true);
  });
}

/** An Edit tool's own strings ARE the hunk: the exact replaced fragment as
 *  deletions followed by the exact replacement as additions. */
export function diffLinesFromEdit(oldText: string | null, newText: string | null): DiffLine[] {
  return [
    ...(oldText ? toLines(oldText).map((text): DiffLine => ({ tone: "del", text })) : []),
    ...(newText ? toLines(newText).map((text): DiffLine => ({ tone: "add", text })) : []),
  ];
}

/** Recover the patch hunks ONE step actually recorded in its code_json input:
 *  MultiEdit `edits[]`, an Edit's old/new strings, an explicit `patch`/`diff`
 *  body, or a Write's full content (all additions - the whole written body).
 *  Empty when the payload carries no patch text. */
export function hunksFromStep(step: ApiStep): DiffHunk[] {
  const input = asRecord(asRecord(parseStepCode(step))?.input);
  if (!input) return [];

  if (Array.isArray(input.edits)) {
    const hunks: DiffHunk[] = [];
    for (const raw of input.edits) {
      const edit = asRecord(raw);
      if (!edit) continue;
      const lines = diffLinesFromEdit(
        str(edit.old_string ?? edit.oldString),
        str(edit.new_string ?? edit.newString),
      );
      if (lines.length > 0) hunks.push(lines);
    }
    return hunks;
  }

  const oldText = str(input.old_string ?? input.oldString);
  const newText = str(input.new_string ?? input.newString);
  if (oldText !== null || newText !== null) {
    const lines = diffLinesFromEdit(oldText, newText);
    return lines.length > 0 ? [lines] : [];
  }

  const patch = str(input.patch ?? input.diff);
  if (patch) return [parsePatchLines(patch)];

  const content = str(input.content ?? input.code);
  if (content) {
    return [toLines(content).map((text, index): DiffLine => ({ tone: "add", text, newLine: index + 1 }))];
  }

  return [];
}

/** Per-file patch hunks across a run's steps, keyed by full path, in step
 *  order. Mirrors the changed-files adapter's attribution rule: a step's patch
 *  is attributed only when the step names exactly ONE file (a multi-file
 *  payload's body cannot be split honestly). */
export function filePatchesFromSteps(steps: readonly ApiStep[]): Map<string, DiffHunk[]> {
  const byPath = new Map<string, DiffHunk[]>();
  for (const step of steps) {
    if (stepFailed(step)) continue;
    const trace = deriveTrace(step);
    if (trace.glyph !== "edit" && trace.glyph !== "write") continue;
    const [entry, ...rest] = parseFileEntries(step);
    if (!entry || rest.length > 0) continue;
    const hunks = hunksFromStep(step);
    if (hunks.length === 0) continue;
    const prior = byPath.get(entry.path);
    if (prior) prior.push(...hunks);
    else byPath.set(entry.path, [...hunks]);
  }
  return byPath;
}

const trimTrailingWhitespace = (text: string) => text.replace(/\s+$/, "");
const substantiveCommentText = (comment: DiffComment): string[] =>
  comment.lines
    .filter((line) => line.tone === "add" || line.tone === "context")
    .map((line) => trimTrailingWhitespace(line.text))
    .filter((text) => /[\p{L}\p{N}]/u.test(text));

const isFullWrite = (hunk: DiffHunk): boolean =>
  hunk.length > 0 &&
  hunk.every((line, index) => line.tone === "add" && line.newLine === index + 1);

/** Classify one sent comment using only the first turn prompted by that exact
 *  review and the patches that turn recorded. This detects a change at the
 *  commented rows, not whether the resulting change is correct. */
function substantiveCommentChanged(
  commentedRows: readonly string[],
  patches: ReadonlyMap<string, readonly DiffHunk[]>,
  path: string,
): boolean {
  const hunks = patches.get(path);
  if (!hunks) return false;
  const commentedText = new Set(commentedRows);
  for (const hunk of hunks) {
    const addedText = new Set(
      hunk
        .filter((line) => line.tone === "add")
        .map((line) => trimTrailingWhitespace(line.text)),
    );
    if (
      hunk.some(
        (line) => {
          const text = trimTrailingWhitespace(line.text);
          return (
            line.tone === "del" &&
            text.length > 0 &&
            !addedText.has(text) &&
            commentedText.has(text)
          );
        },
      )
    ) {
      return true;
    }
    if (isFullWrite(hunk)) {
      const writtenText = new Set(hunk.map((line) => trimTrailingWhitespace(line.text)));
      if (commentedRows.some((text) => !writtenText.has(text))) return true;
    }
  }
  return false;
}

interface StepPatchEvidence {
  readonly patches: Map<string, DiffHunk[]>;
  readonly ambiguousPaths: ReadonlySet<string>;
}

const patchEvidenceCache = new WeakMap<readonly ApiStep[], StepPatchEvidence>();

function cachedStepPatchEvidence(steps: readonly ApiStep[]): StepPatchEvidence {
  const cached = patchEvidenceCache.get(steps);
  if (cached) return cached;
  const ambiguousPaths = new Set<string>();
  for (const step of steps) {
    if (stepFailed(step)) continue;
    const trace = deriveTrace(step);
    if (trace.glyph !== "edit" && trace.glyph !== "write") continue;
    const entries = parseFileEntries(step);
    if (entries.length > 1) {
      for (const entry of entries) ambiguousPaths.add(entry.path);
    }
  }
  const evidence = { patches: filePatchesFromSteps(steps), ambiguousPaths };
  patchEvidenceCache.set(steps, evidence);
  return evidence;
}

/** Classify every comment from a turn that the caller already matched. The
 *  null case is still waiting for that response turn to arrive. */
export function reviewCommentStatusesForTurn(
  sent: SentDiffReview,
  turn: DiffReviewTurn | null,
): DiffCommentStatus[] {
  if (!turn) return sent.comments.map(() => "waiting");
  if (turn.live || isLiveStatus(turn.status)) {
    return sent.comments.map(() => "working");
  }
  const { patches, ambiguousPaths } = cachedStepPatchEvidence(turn.steps);
  return sent.comments.map((comment) => {
    const rows = substantiveCommentText(comment);
    if (rows.length === 0) return "unknown";
    if (substantiveCommentChanged(rows, patches, comment.path)) return "changed";
    return ambiguousPaths.has(comment.path) ? "unknown" : "unchanged";
  });
}

/** Convenience for callers that have not already located the review turn. */
export function reviewCommentStatuses(
  sent: SentDiffReview,
  turns: readonly DiffReviewTurn[],
): DiffCommentStatus[] {
  return reviewCommentStatusesForTurn(sent, findReviewTurn(sent, turns));
}

// ── Presentation ────────────────────────────────────────────────────────────

const LINE_TONE: Record<DiffLineTone, string> = {
  add: "bg-lime-500/10",
  del: "bg-red-500/10",
  context: "",
  meta: "bg-background-secondary-default text-text-tertiary",
};

const MARKER: Record<DiffLineTone, string> = { add: "+", del: "-", context: " ", meta: " " };

const MARKER_TONE: Record<DiffLineTone, string> = {
  add: "text-lime-600",
  del: "text-text-error-primary",
  context: "text-text-tertiary",
  meta: "text-text-tertiary",
};

const isNumbered = (lines: readonly DiffLine[]) =>
  lines.some((line) => line.newLine !== undefined || line.oldLine !== undefined);

function DiffLineRow({ line, numbered = false }: { line: DiffLine; numbered?: boolean }) {
  return (
    <div className={cn("flex gap-2 px-3 font-mono text-[11px] leading-5", LINE_TONE[line.tone])}>
      {numbered && (
        <span aria-hidden className="w-7 shrink-0 select-none text-right tabular-nums text-text-tertiary">
          {line.newLine ?? line.oldLine}
        </span>
      )}
      <span aria-hidden className={cn("w-2.5 shrink-0 select-none", MARKER_TONE[line.tone])}>
        {MARKER[line.tone]}
      </span>
      <span className="min-w-0 flex-1 whitespace-pre-wrap break-all text-text-secondary">
        {line.text || " "}
      </span>
    </div>
  );
}

/** Presentational list of toned diff lines, sharing the run diff surface's exact
 *  grammar (gutter markers + add/del/context tones). Reused by the workpiece
 *  proposal review so an agent-proposed change reads the same as a run edit. */
export function DiffLines({ lines }: { readonly lines: readonly DiffLine[] }) {
  return (
    <div className="py-1">
      {lines.map((line, index) => (
        <DiffLineRow key={index} line={line} />
      ))}
    </div>
  );
}

function badgeKind(kind: string | undefined): FileChangeKind {
  return kind === "add" || kind === "delete" ? kind : "edit";
}

/** The thread's draft review, when the surface can hand it to a reply. */
interface SectionReview {
  readonly comments: readonly DiffComment[];
  readonly add: (draft: DiffCommentDraft) => void;
  readonly remove: (id: string) => void;
}

const NO_COMMENTS: readonly DiffComment[] = [];
const NO_REVIEW_TURNS: readonly DiffReviewTurn[] = [];

interface ReviewTurnMatch {
  readonly sent: SentDiffReview;
  readonly runId: string;
  readonly index: number;
}

interface LocatedReviewTurn extends ReviewTurnMatch {
  readonly turn: DiffReviewTurn;
}

const FileDiffSection = memo(function FileDiffSection(props: {
  file: ChangedFile;
  hunks: readonly DiffHunk[];
  expanded: boolean;
  onToggle: (path: string) => void;
  sectionRef: (path: string, element: HTMLElement | null) => void;
  review: SectionReview | null;
}) {
  const { file, hunks, expanded, onToggle, sectionRef, review } = props;
  const stat =
    typeof file.additions === "number" && typeof file.deletions === "number"
      ? { additions: file.additions, deletions: file.deletions }
      : null;
  return (
    <section
      ref={(element) => sectionRef(file.path, element)}
      data-diff-file={file.path}
      className="overflow-hidden rounded-10 border border-border-button-default"
    >
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => onToggle(file.path)}
        className="flex w-full cursor-pointer items-center gap-2 bg-background-secondary-default px-2.5 py-2 text-left transition-colors hover:bg-background-tertiary-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-border-focus-ring"
      >
        <RiArrowRightSLine
          aria-hidden
          className={cn(
            "size-3.5 shrink-0 text-text-tertiary transition-transform",
            expanded && "rotate-90",
          )}
        />
        <FileKindBadge kind={badgeKind(file.kind)} />
        <span
          className="min-w-0 flex-1 truncate font-mono text-[11px] text-text-secondary"
          title={file.path}
        >
          {file.path}
        </span>
        {stat && hasNonZeroStat(stat) && (
          <span className="shrink-0 font-mono text-[10px] tabular-nums">
            <DiffStatLabel additions={stat.additions} deletions={stat.deletions} layout="inline" />
          </span>
        )}
      </button>
      {/* Collapsed sections keep their (potentially huge) bodies out of the DOM. */}
      {expanded &&
        (hunks.length > 0 ? (
          <div className="divide-y divide-border-button-default/60 border-t border-border-button-default">
            {hunks.map((hunk, hunkIndex) => {
              const numbered = isNumbered(hunk);
              return review ? (
                <CommentableHunk
                  key={hunkIndex}
                  path={file.path}
                  hunk={hunkIndex}
                  lines={hunk}
                  comments={review.comments.filter((comment) => comment.hunk === hunkIndex)}
                  onAdd={review.add}
                  onRemove={review.remove}
                  renderLine={(line) => <DiffLineRow line={line} numbered={numbered} />}
                />
              ) : (
                <div key={hunkIndex} className="py-1">
                  {hunk.map((line, lineIndex) => (
                    <DiffLineRow key={lineIndex} line={line} numbered={numbered} />
                  ))}
                </div>
              );
            })}
          </div>
        ) : (
          <p
            data-testid="diff-no-patch"
            className="border-t border-border-button-default px-3 py-2 text-caption-1-regular text-text-tertiary"
          >
            Patch content not recorded for this change; only the file receipt and line stats are
            available.
          </p>
        ))}
    </section>
  );
});

/** Where line comments go: drafts are kept under `key` (the thread) and the
 *  finished review is handed to `onSend` as one follow-up message. */
export interface DiffReviewTarget {
  readonly key: string;
  readonly onSend: (message: string) => void;
  readonly turns: readonly DiffReviewTurn[];
}

/**
 * The real Diff surface: the T3 changed-files card as the index over per-file
 * collapsible unified-diff sections. Feed `files` from changedFilesFromTimeline
 * (./adapter.ts) and `patches` from filePatchesFromSteps above. With `review`,
 * diff lines take comments that are sent back to the agent together.
 */
export function FileDiffView({
  files,
  patches,
  review = null,
}: {
  files: ReadonlyArray<ChangedFile>;
  patches: ReadonlyMap<string, readonly DiffHunk[]>;
  review?: DiffReviewTarget | null;
}) {
  // Unlisted paths render expanded, so a small change set opens ready to read
  // while a big one starts folded (the perf rule: never O(all-files) DOM up
  // front) - and files streaming in later arrive expanded (live follow).
  const [collapsedPaths, setCollapsedPaths] = useState<ReadonlySet<string>>(
    () =>
      new Set(
        files.length > CHANGED_FILES_AUTO_EXPAND_FILE_LIMIT ? files.map((f) => f.path) : [],
      ),
  );
  const sections = useRef(new Map<string, HTMLElement>());

  const registerSection = useCallback((path: string, element: HTMLElement | null) => {
    if (element) sections.current.set(path, element);
    else sections.current.delete(path);
  }, []);

  const toggleSection = useCallback((path: string) => {
    setCollapsedPaths((prior) => {
      const next = new Set(prior);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);

  // Index card affordance: jump to (and open) that file's diff section.
  const openFile = useCallback(
    (path?: string) => {
      if (!path) return;
      setCollapsedPaths((prior) => {
        if (!prior.has(path)) return prior;
        const next = new Set(prior);
        next.delete(path);
        return next;
      });
      sections.current.get(path)?.scrollIntoView({ behavior: "smooth", block: "start" });
    },
    [],
  );

  const { comments, add, remove, clear } = useDiffComments(review?.key ?? "");
  const {
    sent,
    remember: rememberSent,
    clear: clearSent,
  } = useSentDiffReview(review?.key ?? "");
  const reviewTurns = review?.turns ?? NO_REVIEW_TURNS;
  const reviewTurnMatch = useRef<ReviewTurnMatch | null>(null);
  const reviewByPath = useMemo(() => {
    const byPath = new Map<string, SectionReview>();
    for (const file of files) {
      const own = comments.filter((comment) => comment.path === file.path);
      byPath.set(file.path, { comments: own.length > 0 ? own : NO_COMMENTS, add, remove });
    }
    return byPath;
  }, [files, comments, add, remove]);
  const onSend = review?.onSend;
  const send = useCallback(() => {
    if (!onSend || comments.length === 0) return;
    const record = {
      message: buildReviewMessage(comments),
      comments: [...comments],
      existingRunIds: new Set(reviewTurns.flatMap((turn) => (turn.run?.id ? [turn.run.id] : []))),
      turnCountAtSend: reviewTurns.length,
    };
    rememberSent(record);
    onSend(record.message);
    clear();
  }, [onSend, comments, reviewTurns, rememberSent, clear]);
  const locatedReviewTurn = useMemo<LocatedReviewTurn | null>(() => {
    if (!sent) return null;
    const match = reviewTurnMatch.current;
    if (match?.sent === sent) {
      const direct = reviewTurns[match.index];
      if (direct?.run?.id === match.runId) return { ...match, turn: direct };
      const index = reviewTurns.findIndex((turn) => turn.run?.id === match.runId);
      const reshaped = reviewTurns[index];
      if (reshaped) return { sent, runId: match.runId, index, turn: reshaped };
    }
    const scanStart = Math.min(sent.turnCountAtSend, reviewTurns.length);
    const candidates = reviewTurns.slice(scanStart);
    const turn = findReviewTurn(sent, candidates);
    if (!turn?.run?.id) return null;
    const candidateIndex = candidates.indexOf(turn);
    if (candidateIndex < 0) return null;
    return {
      sent,
      runId: turn.run.id,
      index: scanStart + candidateIndex,
      turn,
    };
  }, [sent, reviewTurns]);
  useEffect(() => {
    reviewTurnMatch.current = locatedReviewTurn
      ? {
          sent: locatedReviewTurn.sent,
          runId: locatedReviewTurn.runId,
          index: locatedReviewTurn.index,
        }
      : null;
  }, [locatedReviewTurn]);
  const matchedReviewTurn = locatedReviewTurn?.turn ?? null;
  const sentStatuses = useMemo(
    () => (sent ? reviewCommentStatusesForTurn(sent, matchedReviewTurn) : []),
    [
      sent,
      matchedReviewTurn?.steps,
      matchedReviewTurn?.live,
      matchedReviewTurn?.status,
    ],
  );

  if (files.length === 0) return null;

  return (
    <div data-session-ui="file-diff-view" className="space-y-3 p-3 pt-0">
      {review && comments.length > 0 && (
        <ReviewBar comments={comments} onSend={send} onDiscard={clear} />
      )}
      {review && sent && (
        <SentReviewCard comments={sent.comments} statuses={sentStatuses} onClear={clearSent} />
      )}
      <ChangedFilesCard files={files} showCompactPreview={false} onOpenFile={openFile} />
      {files.map((file) => (
        <FileDiffSection
          key={file.path}
          file={file}
          hunks={patches.get(file.path) ?? []}
          expanded={!collapsedPaths.has(file.path)}
          onToggle={toggleSection}
          sectionRef={registerSection}
          review={review ? (reviewByPath.get(file.path) ?? null) : null}
        />
      ))}
    </div>
  );
}
