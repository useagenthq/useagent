# UseAgent GitHub Action

This composite action starts one UseAgent run, waits for it to settle, and posts the result on the issue or pull request that triggered the workflow. Pull request comments use GitHub's issue comment endpoint.

## Set up

1. Open UseAgent and select **API keys** in the Settings rail.
2. Enter a name in the **API key name** field and select **Create key**.
3. When **Copy your new key** appears, select **Copy** and store the key. It is not shown again.
4. In the GitHub repository, create an Actions secret named `USEAGENT_API_KEY` with that value.
5. Copy either `integrations/github-action/examples/issue-labeled.yml` or `integrations/github-action/examples/issue-comment.yml` into the repository's `.github/workflows/` folder.

The comment example accepts commands from an `OWNER`, `MEMBER`, or `COLLABORATOR`. GitHub's `COLLABORATOR` association can include read-only collaborators. For stricter control, allow only `OWNER` and `MEMBER`. It requires `/useagent` followed by a space. GitHub evaluates `startsWith()` without regard to case, and the action removes the command word without regard to case, so `/UseAgent fix` sends `fix`. Keep the `author_association` guard so an untrusted commenter cannot spend the organization's UseAgent credits.

For `pull_request` workflows from forks, GitHub does not pass the `USEAGENT_API_KEY` secret and gives `GITHUB_TOKEN` read-only access. The action fails in that situation. A `pull_request_target` workflow, or an `issues` workflow that copies untrusted issue text into `prompt`, can expose that text to the agent. Keep an author or label guard before invoking the action. The label example is safe because only people with triage access or greater can add labels.

## Use

```yaml
- uses: useagenthq/useagent/integrations/github-action@main
  with:
    api-key: ${{ secrets.USEAGENT_API_KEY }}
    prompt: ${{ github.event.issue.title }}
```

The action supports `issues`, `issue_comment`, `pull_request`, and `pull_request_target` event payloads. It still starts the run for another event, but logs that there is no issue or pull request and skips the comment.

The action first runs the repository's package installer for `agent-client`, then installs the action folder from its lockfile. This is required because Bun copies `file:` packages without installing the copied package's own dependencies. A fresh checkout would otherwise be unable to load dependencies such as `@useagent/artifact-workspace`.

The action runs `oven-sh/setup-bun` with Bun 1.3.14. That Bun version stays on `PATH` for later steps in the same job.

The examples use `@main` because no current release tag contains this action folder. When a release does contain it, pin that release tag or, for an immutable reference, a commit SHA instead of `main`.

## Inputs

| Input | Required | Default | Meaning |
|---|---:|---|---|
| `api-key` | Yes | | UseAgent workspace API key. |
| `prompt` | Yes | | Run prompt. One leading `/useagent` command word is removed without regard to case when whitespace or the end follows it. An empty result is rejected before a run starts. |
| `engine` | No | Workspace default | Agent engine. |
| `model` | No | Workspace default | Model. |
| `base-url` | No | Hosted UseAgent origin | Origin for a self-hosted UseAgent server, such as `https://useagent.example.com`. An empty value uses the default owned by `@useagent/agent-client`. |
| `timeout-minutes` | No | 15 | Positive number of minutes to wait for the result. An empty value uses the client default of 15 minutes. |
| `github-token` | No | `${{ github.token }}` | Token used to create the issue or pull request comment. |

## Outputs

| Output | Meaning |
|---|---|
| `run-id` | UseAgent run ID. |
| `status` | `completed`, `failed`, `timeout`, `unknown`, or `not-started`. `unknown` means polling failed. `not-started` means dispatch did not return a confirmed run. |
| `url` | Link to the UseAgent thread. |

## Result comment

The comment contains one status line, the run summary, and a `Thread:` link. The summary is posted as returned, so any `@mentions` in it notify those people. The action does not rewrite the agent's text. It says plainly when no summary was returned. A very large summary is shortened with a note so the full comment stays below GitHub's 65,536 UTF-16 code unit limit. If trimming leaves an open code fence, the action closes it before the note.

The step fails after posting when the run fails or does not finish in time. A timed-out run keeps going in UseAgent, and the comment tells the reader to follow its thread for the result. If a transient poll request fails, the action retries up to three times within the original timeout. If polling still cannot be confirmed, the action writes `unknown`, links the thread, says the run may still be going, and fails. Dispatch sends an `Idempotency-Key` built from the repository, workflow run ID, run attempt, job, and a hash of the prompt, engine and model, so a retried request does not start a second run, while a re-run of the workflow or a different prompt starts a new one. It retries one network failure with the same key. If dispatch still fails and an issue or pull request can be identified, the action says that it could not confirm that the run started and includes the reason. It writes `not-started`. Prompt, API key, output path, and timeout validation stop before dispatch. A failed GitHub comment request also fails the step.

## Scope

This repository action can be referenced from a workflow by path. It is not a GitHub Marketplace listing, and it does not publish or manage a Marketplace release.
