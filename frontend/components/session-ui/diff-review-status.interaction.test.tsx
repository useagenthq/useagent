import { afterEach, beforeEach, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { DiffTurn } from "@/components/chat/diff-pane";
import type { ApiStep } from "@/components/chat/types";

if (typeof window === "undefined") GlobalRegistrator.register({ url: "http://localhost:3000/" });

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { act, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { ComposerPrefillProvider } = await import("@/components/chat/composer-prefill-context");
const { DiffPane } = await import("@/components/chat/diff-pane");
const { buildReviewMessage, resetDiffReviewStoresForTests } = await import("./diff-review");

const ORIGINAL_STEP: ApiStep = {
  id: "step-original",
  run_id: "run-original",
  idx: 1,
  kind: "file",
  label: "routes.ts",
  chip: "file",
  code_json: JSON.stringify({
    tool: "patch",
    input: {
      filePath: "src/routes.ts",
      patch:
        "--- a/src/routes.ts\n+++ b/src/routes.ts\n@@ -1,4 +1,4 @@\n context\n-old one\n+new one\n-old two\n+new two\n-old three\n+new three",
    },
  }),
  created_at: "2026-08-17T00:00:00.000Z",
};

const NEXT_STEP: ApiStep = {
  ...ORIGINAL_STEP,
  id: "step-next",
  run_id: "run-next",
  idx: 2,
  code_json: JSON.stringify({
    tool: "edit",
    input: {
      filePath: "src/routes.ts",
      oldString: "new one\nnew two",
      newString: "new one\nfixed two",
    },
  }),
};

const STREAMED_STEP: ApiStep = {
  ...ORIGINAL_STEP,
  id: "step-streamed",
  run_id: "run-next",
  idx: 3,
  code_json: JSON.stringify({
    tool: "edit",
    input: {
      filePath: "src/routes.ts",
      oldString: "new three",
      newString: "fixed three",
    },
  }),
};

const REVIEW_MESSAGE = buildReviewMessage([
  {
    id: "one",
    path: "src/routes.ts",
    hunk: 0,
    start: 4,
    end: 4,
    lines: [{ tone: "add", text: "new one", newLine: 2 }],
    body: "Comment one",
  },
  {
    id: "two",
    path: "src/routes.ts",
    hunk: 0,
    start: 6,
    end: 6,
    lines: [{ tone: "add", text: "new two", newLine: 3 }],
    body: "Comment two",
  },
  {
    id: "three",
    path: "src/routes.ts",
    hunk: 0,
    start: 8,
    end: 8,
    lines: [{ tone: "add", text: "new three", newLine: 4 }],
    body: "Comment three",
  },
]);

function StatusSession() {
  const [nextRunPrompt, setNextRunPrompt] = useState<string | null>(null);
  return (
    <ComposerPrefillProvider value={() => {}}>
      <DiffPane
        turns={[
          {
            run: { id: "run-original", thread_id: "thread-review", prompt: "Original request" },
            steps: [ORIGINAL_STEP],
            status: "completed" as const,
            live: false,
          },
          ...(nextRunPrompt !== null
            ? [
                {
                  run: {
                    id: "run-next",
                    thread_id: "thread-review",
                    prompt: nextRunPrompt,
                  },
                  steps: [NEXT_STEP],
                  status: "completed" as const,
                  live: false,
                },
              ]
            : []),
        ]}
      />
      <button
        type="button"
        onClick={() => setNextRunPrompt(`Draft before review\n\n${REVIEW_MESSAGE}`)}
      >
        Show next run
      </button>
      <button type="button" onClick={() => setNextRunPrompt("")}>
        Show empty next run
      </button>
      <button
        type="button"
        onClick={() => setNextRunPrompt(`Draft before review\n\n${REVIEW_MESSAGE}`)}
      >
        Load next prompt
      </button>
    </ComposerPrefillProvider>
  );
}

let olderPromptReads = 0;

function settledTurn(id: string): DiffTurn & { run: NonNullable<DiffTurn["run"]> } {
  return {
    run: {
      id,
      thread_id: "thread-review",
      get prompt() {
        olderPromptReads += 1;
        return `Settled prompt ${id}`;
      },
    },
    steps: [],
    status: "completed",
    live: false,
  };
}

const ORIGINAL_TURN = {
  run: { id: "run-original", thread_id: "thread-review", prompt: "Original request" },
  steps: [ORIGINAL_STEP],
  status: "completed" as const,
  live: false,
};

const REVIEW_TURN = {
  run: {
    id: "run-next",
    thread_id: "thread-review",
    prompt: `Draft before review\n\n${REVIEW_MESSAGE}`,
  },
  steps: [NEXT_STEP],
  status: "completed" as const,
  live: false,
};

function LargeThreadSession() {
  const [turns, setTurns] = useState<readonly DiffTurn[]>(() => [
    ...Array.from({ length: 4_999 }, (_, index) => settledTurn(`settled-${index}`)),
    ORIGINAL_TURN,
  ]);
  return (
    <ComposerPrefillProvider value={() => {}}>
      <DiffPane turns={turns} />
      <button type="button" onClick={() => setTurns((current) => [...current, REVIEW_TURN])}>
        Append review turn
      </button>
      <button type="button" onClick={() => setTurns((current) => [...current])}>
        Refresh turns
      </button>
      <button
        type="button"
        onClick={() =>
          setTurns((current) =>
            current.map((turn) =>
              turn.run?.id === "run-next" ? { ...turn, steps: [NEXT_STEP, STREAMED_STEP] } : turn,
            ),
          )
        }
      >
        Stream next step
      </button>
    </ComposerPrefillProvider>
  );
}

function PaginatedSession() {
  const [turns, setTurns] = useState<readonly DiffTurn[]>([ORIGINAL_TURN]);
  return (
    <ComposerPrefillProvider value={() => {}}>
      <DiffPane turns={turns} />
      <button
        type="button"
        onClick={() =>
          setTurns((current) => [
            settledTurn("prepended-1"),
            settledTurn("prepended-2"),
            ...current,
            REVIEW_TURN,
          ])
        }
      >
        Prepend history and append review
      </button>
    </ComposerPrefillProvider>
  );
}

function type(field: HTMLTextAreaElement, text: string) {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(field, text);
  field.dispatchEvent(new Event("input", { bubbles: true }));
}

function button(host: HTMLElement, label: string): HTMLButtonElement {
  const found = [...host.querySelectorAll("button")].find(
    (node) => node.textContent?.trim() === label,
  );
  if (!found) throw new Error(`no ${label} button`);
  return found;
}

async function addReviewComment(host: HTMLElement, label: string, body: string) {
  const row = host.querySelector<HTMLElement>(`[aria-label="${label}"]`);
  if (!row) throw new Error(`no ${label} diff row`);
  await act(async () => {
    row.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
  });
  const form = host.querySelector<HTMLTextAreaElement>('textarea[aria-label^="Comment on"]');
  if (!form) throw new Error("no comment form");
  await act(async () => type(form, body));
  await act(async () => button(host, "Add comment").click());
}

async function sendThreeComments(host: HTMLElement) {
  await addReviewComment(host, "Added line 2: new one", "Comment one");
  await addReviewComment(host, "Added line 3: new two", "Comment two");
  await addReviewComment(host, "Added line 4: new three", "Comment three");
  await act(async () => button(host, "Send comments").click());
}

beforeEach(() => {
  olderPromptReads = 0;
  resetDiffReviewStoresForTests();
});

afterEach(() => {
  document.body.innerHTML = "";
  resetDiffReviewStoresForTests();
});

test("three sent comments distinguish a re-added Edit row from its changed sibling", async () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(<StatusSession />));

  await sendThreeComments(host);

  expect(host.querySelector('[data-testid="sent-diff-review"]')).not.toBeNull();
  expect(
    [...host.querySelectorAll("span")].filter(
      (node) => node.textContent === "Not found in a later run yet",
    ),
  ).toHaveLength(3);

  await act(async () => button(host, "Show next run").click());

  expect(
    [...host.querySelectorAll("span")].filter(
      (node) => node.textContent === "Changed in the next run",
    ),
  ).toHaveLength(1);
  expect(
    [...host.querySelectorAll("span")].filter(
      (node) => node.textContent === "No recorded change to these lines",
    ),
  ).toHaveLength(2);

  await addReviewComment(host, "Added line 2: new one", "A later draft");
  await act(async () => button(host, "Discard").click());
  expect(host.querySelector('[data-testid="sent-diff-review"]')).not.toBeNull();

  await act(async () => button(host, "Clear").click());
  expect(host.querySelector('[data-testid="sent-diff-review"]')).toBeNull();

  await act(async () => root.unmount());
});

test("a review turn matches when its prompt arrives after the turn", async () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(<StatusSession />));

  await sendThreeComments(host);
  await act(async () => button(host, "Show empty next run").click());
  expect(host.textContent).toContain("Not found in a later run yet");

  await act(async () => button(host, "Load next prompt").click());
  expect(host.textContent).not.toContain("Not found in a later run yet");
  expect(host.textContent).toContain("Changed in the next run");

  await act(async () => root.unmount());
});

test("5,000 older turns stay untouched across unmatched updates and new matched steps", async () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(<LargeThreadSession />));

  await sendThreeComments(host);
  expect(host.textContent).toContain("Not found in a later run yet");
  expect(olderPromptReads).toBe(0);

  await act(async () => button(host, "Refresh turns").click());
  expect(host.textContent).toContain("Not found in a later run yet");
  expect(olderPromptReads).toBe(0);

  await act(async () => button(host, "Append review turn").click());
  expect(
    [...host.querySelectorAll("span")].filter(
      (node) => node.textContent === "Changed in the next run",
    ),
  ).toHaveLength(1);
  expect(olderPromptReads).toBe(0);

  await act(async () => button(host, "Stream next step").click());
  expect(
    [...host.querySelectorAll("span")].filter(
      (node) => node.textContent === "Changed in the next run",
    ),
  ).toHaveLength(2);
  expect(olderPromptReads).toBe(0);

  await act(async () => root.unmount());
});

test("a review turn is found after older turns are prepended after send", async () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(<PaginatedSession />));

  await sendThreeComments(host);
  await act(async () => button(host, "Prepend history and append review").click());

  expect(host.textContent).not.toContain("Not found in a later run yet");
  expect(host.textContent).toContain("Changed in the next run");

  await act(async () => root.unmount());
});
