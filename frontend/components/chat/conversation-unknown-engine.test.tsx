import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { Conversation, type Turn } from "./conversation";
import type { ApiRun } from "./types";

// A newer backend can add an engine this page does not know. Its thread still opens and takes
// replies, but "Fork from here" is not offered on its turns: the new-thread composer can only
// start an engine it knows, so the fork would start on a different engine and model.

function settledTurn(engine: string): Turn {
  const run: ApiRun = {
    id: "run-1",
    org_id: null,
    user_id: null,
    prompt: "Check the deploy",
    model: "anthropic/claude-sonnet-5",
    engine,
    status: "completed",
    summary: "The deploy is healthy.",
    duration_ms: null,
    parent_run_id: null,
    child_session: false,
    thread_id: "run-1",
    engine_session_id: null,
    sandbox_id: null,
    repo: null,
    repos: [],
    repo_specs: [],
    resolved_resources: [],
    memory_scope: "org",
    skill_id: null,
    skill_version: null,
    skill_content_hash: null,
    uploads: [],
    created_at: "2026-12-11T09:00:00Z",
    updated_at: "2026-12-11T09:01:00Z",
    steps: [],
  };
  return { run, steps: [], status: "completed", summary: run.summary, live: false, liveText: "", liveReasoning: "" };
}

function render(engine: string): string {
  return renderToStaticMarkup(
    <Conversation
      turns={[settledTurn(engine)]}
      defaultEngine={engine}
      defaultModel="anthropic/claude-sonnet-5"
      defaultMemoryScope="org"
      pendingReply={null}
      onReply={async () => {}}
    />,
  );
}

test("a settled turn on an engine this page knows offers Fork from here", () => {
  expect(render("opencode")).toContain('aria-label="Fork from here"');
});

test("a settled turn on an engine this page does not know shows its answer without Fork from here", () => {
  const markup = render("engine-from-a-newer-backend");
  expect(markup).toContain("The deploy is healthy.");
  expect(markup).not.toContain('aria-label="Fork from here"');
});
