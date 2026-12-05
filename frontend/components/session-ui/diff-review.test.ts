import { describe, expect, test } from "bun:test";
import { composeForkPrompt } from "@/components/chat/fork-prompt";
import type { ApiStep, RunStatus } from "@/components/chat/types";
import {
  buildReviewMessage,
  type DiffComment,
  type DiffReviewTurn,
  findReviewTurn,
  lineRange,
  quoteLines,
  type SentDiffReview,
} from "./diff-review";
import {
  diffLinesFromEdit,
  parsePatchLines,
  reviewCommentStatuses,
  reviewCommentStatusesForTurn,
} from "./file-diff-view";

const PATCH = parsePatchLines(
  "--- a/src/routes.ts\n+++ b/src/routes.ts\n@@ -10,3 +10,3 @@\n keep\n-old line\n+new line\n tail",
);

function comment(overrides: Partial<DiffComment> & Pick<DiffComment, "lines" | "body">): DiffComment {
  return { id: "c", path: "src/routes.ts", hunk: 0, start: 0, end: 0, ...overrides };
}

describe("line numbers", () => {
  test("a numbered @@ header numbers the rows under it on both sides", () => {
    expect(PATCH.slice(3)).toEqual([
      { tone: "context", text: "keep", oldLine: 10, newLine: 10 },
      { tone: "del", text: "old line", oldLine: 11 },
      { tone: "add", text: "new line", newLine: 11 },
      { tone: "context", text: "tail", oldLine: 12, newLine: 12 },
    ]);
  });

  test("ranges prefer the new file, fall back to removed lines, and admit none", () => {
    expect(lineRange(PATCH.slice(3, 6))).toBe("lines 10-11");
    expect(lineRange(PATCH.slice(4, 5))).toBe("removed line 11");
    expect(lineRange(diffLinesFromEdit("a", "b"))).toBeNull();
  });
});

describe("buildReviewMessage", () => {
  test("puts every comment in one message with path, lines and quoted code", () => {
    const message = buildReviewMessage([
      comment({ id: "1", start: 4, end: 5, lines: PATCH.slice(4, 6), body: "Keep the old name. " }),
      comment({
        id: "2",
        path: "src/app.ts",
        lines: diffLinesFromEdit("const a = 1;", "const a = 10;"),
        body: "Why 10?",
      }),
    ]);
    expect(message).toBe(
      [
        "I left 2 comments on your changes. Please address each one:",
        "1. src/routes.ts, line 11\n```diff\n-old line\n+new line\n```\nKeep the old name.",
        "2. src/app.ts, line numbers not recorded, see the quoted code\n```diff\n-const a = 1;\n+const a = 10;\n```\nWhy 10?",
      ].join("\n\n"),
    );
  });

  test("orders by file first commented, then top to bottom inside a file", () => {
    const top = comment({ id: "top", start: 3, end: 3, lines: PATCH.slice(3, 4), body: "top" });
    const later = comment({ id: "later", hunk: 1, lines: PATCH.slice(6, 7), body: "later hunk" });
    const other = comment({ id: "other", path: "b.ts", lines: PATCH.slice(5, 6), body: "other file" });
    const message = buildReviewMessage([later, other, top]);
    expect(message.startsWith("I left 3 comments")).toBe(true);
    expect(message.indexOf("top")).toBeLessThan(message.indexOf("later hunk"));
    expect(message.indexOf("later hunk")).toBeLessThan(message.indexOf("other file"));
  });

  test("a single comment reads in the singular", () => {
    expect(buildReviewMessage([comment({ lines: PATCH.slice(5, 6), body: "ok" })])).toStartWith(
      "I left a comment on your changes. Please address it:",
    );
  });

  test("quoted code containing a fence gets a longer fence", () => {
    expect(quoteLines([{ tone: "add", text: "```ts" }])).toBe("````diff\n+```ts\n````");
  });
});

const SENT_COMMENT = comment({
  id: "sent-1",
  lines: [{ tone: "add", text: "new line", newLine: 11 }],
  body: "Keep the old name",
});
const SENT: SentDiffReview = {
  message: buildReviewMessage([SENT_COMMENT]),
  comments: [SENT_COMMENT],
  existingRunIds: new Set(),
  turnCountAtSend: 0,
};

let turnId = 0;
function turn(
  prompt: string,
  {
    steps = [],
    live = false,
    status = live ? "running" : "completed",
    runStatus = status,
  }: {
    steps?: readonly ApiStep[];
    live?: boolean;
    status?: RunStatus;
    runStatus?: RunStatus;
  } = {},
): DiffReviewTurn {
  turnId += 1;
  const run = { id: `turn-${turnId}`, prompt, status: runStatus };
  return { run, steps, status, live };
}

let statusStepId = 0;
function patchStep(path: string, patch: string): ApiStep {
  statusStepId += 1;
  return {
    id: `status-step-${statusStepId}`,
    run_id: "review-run",
    idx: statusStepId,
    kind: "file",
    label: path,
    chip: "file",
    code_json: JSON.stringify({ tool: "patch", input: { filePath: path, patch } }),
    created_at: "2026-08-17T00:00:00.000Z",
  };
}

function writeStep(path: string, content: string): ApiStep {
  statusStepId += 1;
  return {
    id: `status-step-${statusStepId}`,
    run_id: "review-run",
    idx: statusStepId,
    kind: "file",
    label: path,
    chip: "file",
    code_json: JSON.stringify({ tool: "write", input: { filePath: path, content } }),
    created_at: "2026-08-17T00:00:00.000Z",
  };
}

function editStep(path: string, oldString: string, newString: string): ApiStep {
  statusStepId += 1;
  return {
    id: `status-step-${statusStepId}`,
    run_id: "review-run",
    idx: statusStepId,
    kind: "file",
    label: path,
    chip: "file",
    code_json: JSON.stringify({ tool: "edit", input: { filePath: path, oldString, newString } }),
    created_at: "2026-08-17T00:00:00.000Z",
  };
}

function multiFileEditStep(paths: readonly string[]): ApiStep {
  statusStepId += 1;
  return {
    id: `status-step-${statusStepId}`,
    run_id: "review-run",
    idx: statusStepId,
    kind: "file",
    label: paths.join(", "),
    chip: "file",
    code_json: JSON.stringify({
      tool: "edit",
      input: {
        files: paths.map((path) => ({ path })),
        oldString: "new line",
        newString: "replacement",
      },
    }),
    created_at: "2026-08-17T00:00:00.000Z",
  };
}

describe("findReviewTurn", () => {
  test("finds the exact message appended below an existing draft", () => {
    const found = turn(`Also rename the helper\n\n${SENT.message}`);
    expect(findReviewTurn(SENT, [found])).toBe(found);
  });

  test("finds the exact message inside a legacy follow-up wrapper", () => {
    const found = turn(`Follow-up to a previous task. Context\nNew request: Draft\n\n${SENT.message}`);
    expect(findReviewTurn(SENT, [found])).toBe(found);
  });

  test("matches the raw prompt when quoted code contains New request inside a follow-up wrapper", () => {
    const quoted = comment({
      id: "quoted-marker",
      lines: [{ tone: "add", text: "New request: keep this literal" }],
      body: "Do not treat quoted code as prompt plumbing",
    });
    const sent = {
      message: buildReviewMessage([quoted]),
      comments: [quoted],
      existingRunIds: new Set(),
      turnCountAtSend: 0,
    };
    const found = turn(`Follow-up to a previous task. Context\nNew request: Draft\n\n${sent.message}`);
    expect(findReviewTurn(sent, [found])).toBe(found);
  });

  test("finds the exact message inside a fork-wrapped prompt", () => {
    const found = turn(
      composeForkPrompt({ threadId: "thread-1", turn: 2 }, "Earlier work", `Draft\n\n${SENT.message}`),
    );
    expect(findReviewTurn(SENT, [found])).toBe(found);
  });

  test("does not match review text edited before submission", () => {
    const edited = SENT.message.replace("Keep the old name", "Use the new name");
    expect(findReviewTurn(SENT, [turn(edited)])).toBeNull();
  });

  test("returns the first matching turn", () => {
    const first = turn(SENT.message);
    const second = turn(SENT.message);
    expect(findReviewTurn(SENT, [first, second])).toBe(first);
  });

  test("ignores an older turn whose prompt contains the same review message", () => {
    const older = turn(SENT.message);
    const newer = turn(SENT.message);
    const sent = { ...SENT, existingRunIds: new Set([older.run?.id ?? ""]) };
    expect(findReviewTurn(sent, [older, newer])).toBe(newer);
  });

  test("uses the sent record's run-id set without iterating it on streamed updates", () => {
    class CountingSet extends Set<string> {
      iterations = 0;

      override [Symbol.iterator](): SetIterator<string> {
        this.iterations += 1;
        return super[Symbol.iterator]();
      }
    }
    const counted = new CountingSet(Array.from({ length: 5_000 }, (_, index) => `older-${index}`));
    const sent = { ...SENT, existingRunIds: counted };

    expect(findReviewTurn(sent, [turn("unmatched streamed prompt")])).toBeNull();
    expect(findReviewTurn(sent, [turn("another unmatched streamed prompt")])).toBeNull();
    expect(counted.iterations).toBe(0);
  });

  test("normalizes line endings without changing review text", () => {
    const windowsSent = { ...SENT, message: SENT.message.replace(/\n/g, "\r\n") };
    expect(findReviewTurn(windowsSent, [turn(SENT.message)])).not.toBeNull();
  });
});

describe("reviewCommentStatuses", () => {
  test("classifies an already-matched turn without locating it again", () => {
    const matched = turn(SENT.message, { live: true });
    expect(reviewCommentStatusesForTurn(SENT, matched)).toEqual(["working"]);
    expect(reviewCommentStatusesForTurn(SENT, null)).toEqual(["waiting"]);
  });

  test("reports waiting before a turn stores the sent message", () => {
    expect(reviewCommentStatuses(SENT, [turn("Another request")])).toEqual(["waiting"]);
  });

  test("reports working while the matching turn is live", () => {
    expect(reviewCommentStatuses(SENT, [turn(SENT.message, { live: true })])).toEqual(["working"]);
  });

  test("uses the top-level turn status for liveness, not the stored run status", () => {
    expect(
      reviewCommentStatuses(SENT, [
        turn(SENT.message, { live: false, status: "running", runStatus: "running" }),
      ]),
    ).toEqual(["working"]);
    expect(
      reviewCommentStatuses(SENT, [
        turn(SENT.message, { live: false, status: "completed", runStatus: "running" }),
      ]),
    ).toEqual(["unchanged"]);
  });

  test("reports changed for an exact deleted-line text match", () => {
    const steps = [patchStep("src/routes.ts", "@@ -1 +1 @@\n-new line\n+replacement")];
    expect(reviewCommentStatuses(SENT, [turn(SENT.message, { steps })])).toEqual(["changed"]);
  });

  test("does not use line-number overlap without a deleted-text match", () => {
    const steps = [patchStep("src/routes.ts", "@@ -10,3 +10,3 @@\n keep\n-different\n+replacement\n tail")];
    expect(reviewCommentStatuses(SENT, [turn(SENT.message, { steps })])).toEqual(["unchanged"]);
  });

  test("reports unchanged when the review turn never touched the path", () => {
    const steps = [patchStep("src/other.ts", "@@ -1 +1 @@\n-new line\n+replacement")];
    expect(reviewCommentStatuses(SENT, [turn(SENT.message, { steps })])).toEqual(["unchanged"]);
  });

  test("reports unknown for punctuation-only and blank commented rows", () => {
    const rows = comment({
      id: "non-substantive",
      lines: [{ tone: "add", text: "}" }, { tone: "context", text: "   " }],
      body: "Review these rows",
    });
    const record = {
      message: buildReviewMessage([rows]),
      comments: [rows],
      existingRunIds: new Set(),
      turnCountAtSend: 0,
    };
    const steps = [patchStep("src/routes.ts", "@@\n-}\n-   \n+replacement")];
    expect(reviewCommentStatuses(record, [turn(record.message, { steps })])).toEqual(["unknown"]);
  });

  test("ignores a commented deletion row and reports unknown", () => {
    const removed = comment({
      id: "removed-row",
      lines: [{ tone: "del", text: "old line" }],
      body: "Review this removed row",
    });
    const record = {
      message: buildReviewMessage([removed]),
      comments: [removed],
      existingRunIds: new Set(),
      turnCountAtSend: 0,
    };
    const steps = [patchStep("src/routes.ts", "@@\n-old line\n+replacement")];
    expect(reviewCommentStatuses(record, [turn(record.message, { steps })])).toEqual(["unknown"]);
  });

  test("ignores trailing whitespace in deleted-line text matches", () => {
    const spaced = comment({
      id: "spaced",
      lines: [{ tone: "add", text: "new line   " }],
      body: "Keep this",
    });
    const record = {
      message: buildReviewMessage([spaced]),
      comments: [spaced],
      existingRunIds: new Set(),
      turnCountAtSend: 0,
    };
    const steps = [patchStep("src/routes.ts", "@@\n-new line\t\n+replacement")];
    expect(reviewCommentStatuses(record, [turn(record.message, { steps })])).toEqual(["changed"]);
  });

  test("an Edit deletion is evidence only when the same row is not re-added", () => {
    const first = comment({
      id: "first-edit-row",
      lines: [{ tone: "add", text: "new one" }],
      body: "Review the first row",
    });
    const second = comment({
      id: "second-edit-row",
      lines: [{ tone: "add", text: "new two" }],
      body: "Review the second row",
    });
    const record = {
      message: buildReviewMessage([first, second]),
      comments: [first, second],
      existingRunIds: new Set(),
      turnCountAtSend: 0,
    };
    const steps = [editStep("src/routes.ts", "new one\nnew two", "new one\nfixed two")];
    expect(reviewCommentStatuses(record, [turn(record.message, { steps })])).toEqual([
      "unchanged",
      "changed",
    ]);
  });

  test("reports an unattributed multi-file edit as unknown unless other evidence changed it", () => {
    const ambiguous = multiFileEditStep(["src/routes.ts", "src/other.ts"]);
    expect(reviewCommentStatuses(SENT, [turn(SENT.message, { steps: [ambiguous] })])).toEqual([
      "unknown",
    ]);
    const changed = patchStep("src/routes.ts", "@@ -1 +1 @@\n-new line\n+replacement");
    expect(
      reviewCommentStatuses(SENT, [turn(SENT.message, { steps: [ambiguous, changed] })]),
    ).toEqual(["changed"]);
  });

  test("a full write that keeps the substantive row is unchanged", () => {
    const steps = [writeStep("src/routes.ts", "header\nnew line\nfooter\n")];
    expect(reviewCommentStatuses(SENT, [turn(SENT.message, { steps })])).toEqual(["unchanged"]);
  });

  test("a full write that drops the substantive row is changed", () => {
    const steps = [writeStep("src/routes.ts", "header\nreplacement\nfooter\n")];
    expect(reviewCommentStatuses(SENT, [turn(SENT.message, { steps })])).toEqual(["changed"]);
  });

  test("uses recorded patches from a failed review turn", () => {
    const steps = [patchStep("src/routes.ts", "@@ -1 +1 @@\n-new line\n+replacement")];
    const failed: DiffReviewTurn = {
      run: { id: "failed-turn", prompt: SENT.message },
      steps,
      status: "failed",
      live: false,
    };
    expect(reviewCommentStatuses(SENT, [failed])).toEqual(["changed"]);
  });
});
