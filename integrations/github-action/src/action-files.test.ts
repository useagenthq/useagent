import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "..");

function readRequired(relativePath: string): string {
  const path = resolve(root, relativePath);
  expect(existsSync(path)).toBe(true);
  return readFileSync(path, "utf8");
}

test("action metadata pins Bun, installs its lockfile, and passes inputs through env", () => {
  const action = readRequired("action.yml");
  expect(action).toContain("using: composite");
  expect(action).toContain("uses: oven-sh/setup-bun@v2");
  expect(action).toContain("bun-version: 1.3.14");
  expect(action).toContain("working-directory: ${{ github.action_path }}/../..");
  expect(action).toContain("run: bun scripts/install-package.ts agent-client");
  expect(action).toContain("run: bun install --frozen-lockfile");
  expect(action).toContain("USEAGENT_API_KEY: ${{ inputs.api-key }}");
  expect(action).toContain("USEAGENT_PROMPT: ${{ inputs.prompt }}");
  expect(action).toContain("USEAGENT_PR_REVIEW: ${{ inputs.pr-review }}");
  expect(action).toContain("USEAGENT_FIX_CI: ${{ inputs.fix-ci }}");
  expect(action).toContain("USEAGENT_MAX_REVIEW_FINDINGS: ${{ inputs.max-review-findings }}");
  expect(action).toContain("USEAGENT_MAX_CI_FIX_ATTEMPTS: ${{ inputs.max-ci-fix-attempts }}");
  expect(action).toContain("USEAGENT_TIMEOUT_MINUTES: ${{ inputs.timeout-minutes }}");
  expect(action).toContain("GITHUB_EVENT_PATH: ${{ github.event_path }}");

  for (const line of action.split("\n").filter((value) => value.trimStart().startsWith("run:"))) {
    expect(line).not.toContain("${{ inputs.");
    expect(line).not.toContain("${{ github.event.");
  }

  const clientInstall = action.indexOf("run: bun scripts/install-package.ts agent-client");
  const actionInstall = action.indexOf("run: bun install --frozen-lockfile");
  expect(clientInstall).toBeGreaterThan(-1);
  expect(actionInstall).toBeGreaterThan(clientInstall);
});

test("package and documented files exist", () => {
  const packageJson = readRequired("package.json");
  expect(packageJson).toContain('"@useagent/agent-client": "file:../../packages/agent-client"');
  const readme = readRequired("README.md");
  expect(readme).toContain("**API key name**");
  expect(readme).toContain("**Create key**");
  expect(readme).toContain("It is not shown again.");
  expect(readme).toContain("useagenthq/useagent/integrations/github-action@main");
  expect(readme).toContain("An empty value uses the client default of 15 minutes.");
  expect(readme).toContain("does not pass the `USEAGENT_API_KEY` secret");
  expect(readme).toContain("gives `GITHUB_TOKEN` read-only access");
  expect(readme).toContain("A `pull_request_target` workflow");
  expect(readme).toContain("copies untrusted issue text into `prompt`");
  expect(readme).toContain("only people with triage access or greater can add labels");
  expect(readme).toContain("any `@mentions` in it notify those people");
  expect(readme).toContain("does not rewrite the agent's text");
  expect(readme).toContain("stays on `PATH` for later steps in the same job");
  expect(readme).toContain("A timed-out run keeps going in UseAgent");
  expect(readme).toContain("GitHub's `COLLABORATOR` association can include read-only collaborators.");
  expect(readme).toContain("For stricter control, allow only `OWNER` and `MEMBER`.");
  expect(readme).toContain("`not-started`");
  expect(readRequired("action.yml")).toContain("completed, failed, timeout, unknown, or not-started.");
  const labeledExample = readRequired("examples/issue-labeled.yml");
  expect(labeledExample).toContain("github.event.label.name == 'agent'");
  expect(labeledExample).toContain("useagenthq/useagent/integrations/github-action@main");
  const commentExample = readRequired("examples/issue-comment.yml");
  expect(commentExample).toContain("startsWith(github.event.comment.body, '/useagent ')");
  expect(commentExample).not.toContain("startsWith(github.event.comment.body, '/useagent')");
  expect(commentExample).toContain('"OWNER", "MEMBER", "COLLABORATOR"');
  expect(commentExample).toContain("useagenthq/useagent/integrations/github-action@main");

  const prReviewExample = readRequired("examples/pr-review.yml");
  expect(prReviewExample).toContain('pr-review: "true"');
  expect(prReviewExample).toContain("github.event.pull_request.head.repo.full_name == github.repository");
  expect(prReviewExample).toContain("!github.event.pull_request.head.repo.fork");
  expect(prReviewExample).toContain("useagenthq/useagent/integrations/github-action@main");

  const fixCiExample = readRequired("examples/fix-ci.yml");
  expect(fixCiExample).toContain('fix-ci: "true"');
  expect(fixCiExample).toContain("github.event.workflow_run.conclusion == 'failure'");
  expect(fixCiExample).toContain("github.event.workflow_run.head_repository.full_name == github.repository");
  expect(fixCiExample).toContain("!github.event.workflow_run.head_repository.fork");
  expect(fixCiExample).toContain("useagenthq/useagent/integrations/github-action@main");

  for (const docFile of ["action.yml", "README.md", "examples/pr-review.yml", "examples/fix-ci.yml"]) {
    expect(readRequired(docFile)).not.toContain("—");
  }
});
