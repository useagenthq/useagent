import { afterEach, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { type ForkDraft, readForkDraft, stashForkDraft } from "./thread-fork";

if (typeof window === "undefined") GlobalRegistrator.register({ url: "http://localhost:3000/" });

afterEach(() => {
  window.sessionStorage.clear();
});

function draft(engine: string): ForkDraft {
  return {
    source: { threadId: "thread-1", turn: 2 },
    title: "Check the deploy",
    context: "Check the deploy\n\nThe deploy is healthy.",
    repos: [],
    engine,
    model: "anthropic/claude-sonnet-5",
    reasoningEffort: null,
  };
}

test("a stashed fork draft reads back on the new-thread page", () => {
  expect(stashForkDraft("run-1", draft("opencode"))).toBe(true);
  expect(readForkDraft("run-1")).toEqual(draft("opencode"));
});

// A newer page in the same tab can stash a draft for an engine this page does not know. The
// new-thread composer starts only engines it knows, so the page opens as a plain new thread
// rather than moving the fork to another engine and model.
test("a stashed fork draft for an engine this page does not know reads as none", () => {
  expect(stashForkDraft("run-1", draft("engine-from-a-newer-backend"))).toBe(true);
  expect(readForkDraft("run-1")).toBeNull();
});
