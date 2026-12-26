# @useagent/cli (`useagent`)

Fan monotonous tasks out to your hosted useAgent org from a local machine, in
parallel, and collect verified results. A local agent (Claude Code etc.) drives the
cloud fleet through the bundled MCP server; a human drives it through the CLI.

Every task becomes a normal cloud run in your org's event ledger. Each run can pick its
own engine and model. Optional QC posts a verifier reply in the same thread and records
a `VERDICT: PASS|FAIL` next to the work it judges.

## Install

Runtime is [Bun](https://bun.sh). Once published:

```
bunx @useagent/cli --help
```

Inside this repo (unpublished), run the bin directly:

```
bun packages/cli/src/bin.ts --help
```

## Configuration

| Variable            | Required | Default                                            |
| ------------------- | -------- | -------------------------------------------------- |
| `USEAGENT_API_KEY`  | yes      | -                                                  |
| `USEAGENT_BASE_URL` | no       | `DEFAULT_BASE_URL` (from `@useagent/agent-client/fleet`) |

The key is sent verbatim as `Authorization: Bearer <key>` on every request. The default
hosted origin lives in one place - the `DEFAULT_BASE_URL` constant - so run `useagent
--help` to see the current value.

Keys are made in the web app under Settings, API keys (`<base url>/settings#apikeys`).
When the key is missing, or the server answers 401, the CLI prints that link and exits 1.
A 403 means the server accepted the key but refused the request, so check the key's
workspace instead of replacing it. The MCP tools return the same messages.

## Commands

Every command accepts `-h` or `--help` and prints its usage without an API key.

### `useagent run "<prompt>"`

Dispatch one task; print the run id and its web URL.

```
useagent run "summarize the release notes" --engine codex --repo acme/web
useagent run "reply with exactly OK" --watch
```

Flags: `--engine <id>`, `--model <id>`, `--repo owner/name` (repeatable), `--watch`
(poll and stream status lines, then print the final answer).

### Show runs in Herdr

`run --watch` shows working, blocked, done, or failed in its Herdr pane.
Each pane follows one watched run; the CLI stays silent if another agent takes it.
Done or failed remains until the shell prompt returns and Herdr clears it (failed labels expire after one minute). Gateway approvals do not block. On timeout or lost contact, the pane is released while the run continues.
See [Show runs in Herdr](../../docs-site/docs/getting-started/cli.mdx#show-runs-in-herdr) for details.

### Show runs in Rex

Run `useagent run "..." --watch` to show its state in Rex's tab headers and session picker. Nothing needs installing or adding to Rex's agent integrations. Other CLI commands do not report status.
The CLI does not show or answer approval and question prompts yet; answer them in the web app. On timeout or lost contact it reports idle. If you stop the CLI with Ctrl-C, the CLI reports idle before it exits.
See [Show runs in Rex](../../docs-site/docs/getting-started/cli.mdx#show-runs-in-rex) for details.

### `useagent fan <tasks.jsonl>`

One JSON object per line: `{ "prompt": "...", "engine": "...", "model": "...", "repos": ["owner/name"] }`
(`prompt` required, the rest optional). Dispatches with bounded concurrency, waits for
each run to settle, optionally verifies, and writes one result object per line.

```
useagent fan tasks.jsonl --parallel 6 --qc "Did it fully answer? Emit VERDICT: PASS or VERDICT: FAIL." --out results.jsonl
```

Each result line: `{ runId, status, verdict?, answer, url }` (plus `prompt`, and `error`
on a dispatch failure). A summary table prints to stderr; the JSONL goes to `--out` (or
stdout when omitted).

`fan` exits 0 only when every run completed and, with `--qc`, every verifier answered
`VERDICT: PASS`. Only completed runs are sent to the verifier. A verifier run that fails
or times out is reported as `verification_error`, and a verifier that gives no verdict
leaves `verdict: "unknown"`; both make `fan` exit 1.

### `useagent status <runId>`

One-shot current status + answer for a run.

### `useagent mcp`

Start a stdio MCP server exposing the fleet to a local agent. Tools:

- `dispatch_task` - dispatch one task, return the run id immediately.
- `dispatch_parallel` - dispatch many (bounded concurrency), return run ids immediately.
- `dispatch_batch` - atomically accept 1-20 tasks as one durable idempotent batch.
- `get_run_result` - settle-aware collect; pass `qc` to also run an in-thread verifier.
- `list_recent_runs` - recent runs for the org.

Register it with Claude Code:

```
claude mcp add useagent-fleet -- bunx @useagent/cli mcp
```

(Set `USEAGENT_API_KEY` in the environment Claude Code launches the server with.)

### Use UseAgent from Zed (ACP)

`useagent acp` starts an Agent Client Protocol v1 agent over stdio. It creates
normal cloud runs, streams assistant text and top-level tool-call rows into the
editor, and sends later prompts as replies in the same UseAgent thread. Tool
rows show the tool name and a short target such as the program, file path, or
host, plus live status.

Add a custom agent server to Zed's `settings.json`:

```json
{
  "agent_servers": {
    "UseAgent": {
      "type": "custom",
      "command": "useagent",
      "args": ["acp"],
      "env": {
        "USEAGENT_API_KEY": "uak_replace_me"
      }
    }
  }
}
```

Set `USEAGENT_BASE_URL` in `env` too when the server is not the default hosted
origin. Keep the key in local editor settings, not a repository.

### Load or resume after a restart

ACP requires `session/new` to return before the first prompt exists, so a new
session initially has a process-local ID. The first prompt creates a root run
and stores a durable alias from that ACP session ID to the UseAgent thread ID.
After restarting the ACP process, the editor can use the original ID from
`session/new` or a known UseAgent thread ID. Use `session/load` to replay each
saved prompt, its tool calls, and the run's saved final answer (a run that saved
no answer shows only its prompt and tool calls).
Progress narration is not replayed. The UseAgent web app shows the full trace.
Use `session/resume` to continue without replay. The next prompt continues the
same thread. If a cloud run is still active, loading shows its finished tool
calls and links to the web app to follow the run. If history cannot finish,
including when an older server omits the `history-end` marker, `session/load`
shows a notice and continues the same thread without replaying the saved
conversation.

Each alias is stored as an independent record in
`$XDG_STATE_HOME/useagent/acp-sessions/`, or in
`~/.local/state/useagent/acp-sessions/` when `XDG_STATE_HOME` is unset. Set
`USEAGENT_ACP_STATE_DIR` to use another directory, for example when isolating an
editor or test environment; the records then go to `useagent/acp-sessions/`
inside it. That folder retains the 500 most recently saved session aliases and
each record contains a schema version, the ACP session ID, and the thread ID.

This first ACP slice sends tool-call rows, but does not accept approvals in the
editor, or stop the cloud run on `session/cancel`. An approval produces one
message with the web session link. Cancel stops following and resolves the ACP
turn as cancelled, while the cloud run continues until it finishes or is
stopped in the web app. If cancellation happens while dispatch is still
pending, the turn resolves immediately, but the session stays busy until the
dispatch outcome is known so another prompt cannot fork the thread. Image,
audio, embedded-resource, and client MCP-server
prompt input are not supported. Registry listing is also not included yet.

## Latency

Claiming a warm-pool sandbox is typically seconds; a cold start can be tens of seconds.
`fan` and `get_run_result` poll until each run settles, so budget accordingly for large
batches. Live end-to-end use needs a real `USEAGENT_API_KEY` (org API keys ship
separately).
