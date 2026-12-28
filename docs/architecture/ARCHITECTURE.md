# useAgent architecture map

Repository map verified against the `origin/main` base commit **`f79222ca`**. All paths are
repository-root-relative. This document describes the checked-in code, not a deployment claim.

Companions:

- [`docs/architecture/architecture-graph.md`](./architecture-graph.md) contains the diagrams.
- [`docs/architecture/request-flow.html`](./request-flow.html) is the existing request-flow visual.

When code moves, rewrite the affected section and re-check every cited line. Keep this document
and `docs/architecture/architecture-graph.md` consistent.

## 1. Runtime shape

The product has two user-facing execution lanes over one durable run/thread model:

| Lane | Execution | Durable and live delivery |
|---|---|---|
| Agent engines (`opencode`, `claude`, `codex`, `pi`) | A provider-native engine runs inside a per-thread Cube, Daytona, or Box sandbox; the backend dispatches one provider turn. | Runs, steps, raw provider events, and sealed canonical events are stored in Postgres. The browser also receives process-local live frames. |
| Direct Chat (`chat`) | The worker retrieves read-only knowledge/memory context and streams an OpenRouter completion directly. It does **not** create or use a sandbox. | It uses the same run, command, step, transient-delta, finalization, and thread-SSE paths as agent turns. |

The Chat split is explicit in the worker: `chat` branches before agent context and adapter setup
(`backend/src/worker.ts:L252-L255`), and its direct provider call lives in
`backend/src/worker.ts:L355-L442` and `backend/src/chat/stream.ts:L112-L176`. The session UI hides
terminal/desktop runtime surfaces for Chat (`frontend/components/chat/session-view.tsx:L481-L494`).
Chat remains in the server's user-facing engine/readiness catalog
(`backend/src/runs/engine-readiness.ts:L15-L16`, `backend/src/runs/engine-readiness.ts:L290-L307`),
and the current new-thread engine picker includes it as a first-class choice
(`frontend/app/(workspace)/agent/new/new-task-composer.tsx:L192-L213`,
`frontend/components/chat/engine-picker.tsx:L93-L100`).

The frontend is Next.js/React, the backend is Bun/Hono/Postgres/Drizzle, and shared code is in
thirteen private `@useagent/*` packages linked with `file:` dependencies rather than a workspace.

### 1.1 Native engine boundary

Codex, Claude Code, OpenCode, and Pi are native engines. Each keeps its own driver, wire protocol, native session identity,
event grammar, lifecycle controls, approval and question behavior, and child-event
semantics. The canonical event layer translates those native events for durable
storage and UI projection; it does not replace the engine protocol.

Cube, Daytona, and Box are execution substrates only. Selecting a sandbox
provider may change its runtime layout, credentials, preview transport, or
resource capabilities, but it must not select a different engine transport or
rewrite native session behavior. There is no compatibility transport: the ACP
lane and the direct OpenCode server were removed once every engine ran on its
native driver, so an engine either has a native driver or is not an engine.

An engine/provider pair that cannot boot the engine's native runtime is
unsupported. Admission and readiness must fail closed before a turn starts;
the system must not fall back to another engine or a reduced lifecycle.

## 2. Ingress and transport scope

### 2.1 Durable run acceptance

Most new work converges on `acceptRunCommand`. It validates a new engine/model decision, commits the
run and `run.create` command atomically, deduplicates keyed retries by organization and payload
fingerprint, and publishes a post-commit lifecycle signal
(`backend/src/commands/service.ts:L313-L457`, `backend/src/commands/service.ts:L473-L479`). Current product ingress paths are:

- web/API: `backend/src/runs/routes.ts:L428-L441`
- Slack: `backend/src/slack/events.ts:L717-L750`
- schedules: `backend/src/schedules/fire.ts:L202-L249`
- skills: `backend/src/skills/routes.ts:L378-L400`
- child sessions: `backend/src/runs/child-sessions.ts:L230-L253`
- fleet batches enter through `insertCommandWithRun` after model, provider, resource, replay, and
  capacity preflight (`backend/src/fleet/batch-service.ts:L140-L195`,
  `backend/src/fleet/batch-service.ts:L260-L304`)
- child-thread batches enter through `insertCommandWithRun` after parent, replay, model, resource,
  and capacity preflight (`backend/src/runs/child-thread-batch-service.ts:L77-L156`,
  `backend/src/runs/child-thread-batch-service.ts:L208-L226`)

This is a **run-creation** convergence point, not the only control path. Cancellation is a separate
durable `run.cancel` command (`backend/src/commands/cancel.ts:L14-L29`), and question/approval
responses are control traffic for an already-running native session
(`backend/src/runs/provider-session-routes.ts:L12-L31`,
`backend/src/runs/provider-session-routes.ts:L61-L76`).

### 2.2 CLI and local MCP

`packages/cli` adds no backend execution protocol. Human commands `run`, `fan`, and `status` call
the fleet client (`packages/cli/src/bin.ts:L23-L29`); that client uses the HTTP run and thread APIs
and the server-owned `/api/fleet/batches` API through `dispatch_batch`
(`packages/agent-client/src/fleet.ts:L286-L317`, `packages/agent-client/src/fleet.ts:L382-L400`,
`backend/src/fleet/batch-service.ts:L260-L304`).
`--watch` and batch settlement poll durable thread state; they do not consume the browser SSE
(`packages/cli/src/commands.ts:L24-L46`, `packages/agent-client/src/fleet.ts:L402-L436`).

`useagent mcp` is a **local stdio MCP transport** that exposes five fleet tools to a local agent
(`packages/cli/src/mcp.ts:L1-L5`, `packages/cli/src/mcp.ts:L34-L110`). Tool handlers then call the
same authenticated fleet client; the backend does not expose a second MCP-specific run lane.

## 3. Command, capacity, and worker execution

Each thread is sequential. Under a per-thread advisory lock, `claimNextRun` refuses to claim when
a `run.create` command is already dispatched, otherwise CAS-updates the oldest queued command
(`backend/src/commands/dispatch.ts:L63-L94`). The fleet pump then consults durable admission and
only spawns after admission succeeds (`backend/src/fleet/pump.ts:L16-L35`).

Acceptance writes a `run_admissions` row in the same transaction as the run and command
(`backend/src/commands/repo.ts:L83-L125`, `backend/src/commands/repo.ts:L187-L217`). Admission
decisions are serialized by a database
advisory lock; an absent admission row is a documented legacy/direct-create compatibility bypass
that admits without a lease (`backend/src/fleet/admission.ts:L36-L57`).

For agent engines, the worker marks the run running, creates the initial durable step, constructs
the engine context, and calls `runProviderTurn` once
(`backend/src/worker.ts:L140-L163`, `backend/src/worker.ts:L191-L200`,
`backend/src/worker.ts:L561-L622`). Provider registration and the production driver/adapter
dispatch are in `backend/src/engines/index.ts:L66-L82` and
`backend/src/engines/index.ts:L119-L140`.

## 4. Event and UI delivery lanes

Postgres is the durable replay source, but the UI also has a deliberately transient live lane.
These paths must not be collapsed into one claim:

| Lane | Authority and lifetime | Browser path |
|---|---|---|
| `runs` + `steps` | Durable lifecycle and compatibility projection. | Thread snapshot/run/step frames. |
| `provider_events` | Durable bounded native capture with per-run sequence. | Replayed native frames and live native frames. |
| `canonical_events` | Durable provider-neutral projection. A run is trusted as canonical only after its canonicalization outbox completes: `complete`, or `complete_degraded` when the capture ledger (`run_capture_loss`) counted provider frames that failed to persist after retry. Both are final and trusted; the degraded seal carries the loss count so the UI can say part of the run's activity is missing. | Canonical and canonical-complete frames. |
| `turnStream` | Process-local live answer/reasoning deltas. Answer text is capped and retained briefly; reasoning is live-only. Neither is reconnect truth. | `delta` frames, then cleared when the run settles. |

The transient contract is defined in `backend/src/runs/turn-stream.ts:L1-L22`; buffering and
eviction are implemented in `backend/src/runs/turn-stream.ts:L55-L135`. The worker publishes into
it (`backend/src/worker.ts:L599-L606`), and the thread SSE subscribes per run
(`backend/src/runs/routes.ts:L714-L737`). The frontend batches frames per animation frame
(`frontend/components/chat/use-thread-stream.ts:L321-L375`) and clears transient answer/reasoning
on durable settlement (`frontend/components/chat/thread-store.ts:L272-L285`).

The thread SSE route is authorized from the root run, derives the thread server-side, and
streams `resume`, `snapshot`, `run`, `step`, `delta`, `native`, `canonical`,
`canonical-complete`, `history-end`, and `done` frames. It sends `history-end`
with `{threadId}` once per connection, after replaying the snapshot, native history,
canonical history, and canonical completion records, and before live frames
(`backend/src/runs/routes.ts`). If its in-memory queue overflows, the connection
closes so the client can reconnect to a fresh durable snapshot.

Raw provider events persist before native publication
(`backend/src/runs/provider-events.ts:L457-L485`). Canonicalization drains in-flight capture,
computes a source watermark, replaces the run's canonical rows transactionally, and publishes
after commit (`backend/src/runs/canonicalization-outbox.ts:L132-L158`,
`backend/src/runs/canonicalization-outbox.ts:L171-L199`,
`backend/src/runs/canonicalization-outbox.ts:L210-L228`).

## 5. Terminal-path matrix

There is no single terminal seam. `finalizeRun` is the normal side-effectful path, while several
pre-execution or legacy paths deliberately update terminal state without it.

| Trigger | Terminal writer | Side effects and follow-up |
|---|---|---|
| Normal mock, Chat, or provider success/failure; worker setup failure | `finalizeRun` | First finalizer wins via `completeRun`; releases a lease; conditionally enqueues memory, Slack/automation delivery, canonicalization, and learning; publishes `settled`. The worker finally settles the command, releases/synchronizes admission, and pumps the thread. |
| Boot/adaptive recovery, expired-lease failure, running cancel with no live actor | `finalizeRun` | Same finalization transaction; each caller separately settles/pumps or synchronizes its recovery state. |
| Queued cancellation | direct `completeRun` inside `acceptRunCancel` | In the same transaction: fails the never-started run, completes its `run.create`, releases its lease, and marks admission `canceled`; then publishes `cancelled`. It bypasses finalization outboxes because no turn ran. |
| Invalid admission request | direct `completeRun` inside `admitClaimedRun` | Marks admission failed; the fleet pump settles the command. It bypasses `finalizeRun`. |
| Legacy/inconsistent non-terminal run with no active command at boot | direct bulk SQL update in `failCommandlessStaleRuns` | Marks the orphan failed. It bypasses `finalizeRun` and its side-effect outboxes. |

Evidence: normal finalization transaction and post-commit signal
(`backend/src/runs/finalize.ts:L431-L451`, `backend/src/runs/finalize.ts:L464-L728`); worker
settle/pump (`backend/src/worker.ts:L129-L138`); queued cancel
(`backend/src/commands/cancel.ts:L120-L180`); invalid admission
(`backend/src/fleet/admission.ts:L97-L100`, `backend/src/fleet/pump.ts:L22-L32`); commandless
recovery (`backend/src/commands/dispatch.ts:L180-L195`, `backend/src/runs/recovery.ts:L175-L189`).

`completeRun` itself is a guarded status update: only `queued` or `running` can transition, so the
first terminal writer wins (`backend/src/runs/run-state.ts:L80-L94`).

## 6. Sandboxes, fleet, and recovery

`SandboxProvider` is provider-neutral, with Daytona, Cube and Box implementations shipped as plugin packages (`packages/sandbox-*`) behind the registry in `backend/src/sandboxes/plugins.ts`
(`packages/sandbox-contract/src/index.ts:L14-L20`, `packages/sandbox-contract/src/index.ts:L240-L276`).
The code default is Daytona when `SANDBOX_PROVIDER` is unset
(`backend/src/sandboxes/provider.ts:L47-L54`); the checked-in Compose example uses Daytona and
documents Cube as an external option (`deploy/compose/env.example:L49-L60`,
`deploy/compose/env.example:L103-L107`).

Capacity is represented by one optional admission row per run and a history of leases, with at
most one active/reclaiming lease per run (`backend/src/db/schema/fleet.ts:L59-L108`,
`backend/src/db/schema/fleet.ts:L110-L160`). The reconciler refreshes inventory, synchronizes
admissions, heartbeats live leases, and reclaims expired leases
(`backend/src/fleet/reconciler.ts:L240-L287`).

Run recovery and fleet reconciliation are distinct. Boot recovers dispatched commands and may
adopt, park, or fail their native sessions (`backend/src/runs/recovery.ts:L163-L189`,
`backend/src/runs/recovery.ts:L221-L375`); the fleet
reconciler owns capacity and expired sandbox leases.

## 7. Knowledge gateway and production secret boundary

Sandboxed engines call the separate knowledge/provider gateway with a short-lived HMAC capability.
The token carries org, user, thread, run, scope, and expiry; invalid or expired tokens fail closed
(`backend/src/knowledge/gateway/token.ts:L23-L48`, `backend/src/knowledge/gateway/token.ts:L100-L148`).
The gateway re-resolves exactly one currently-running authorized row before a tool call
(`backend/src/knowledge/gateway/run-authorization.ts:L15-L30`,
`backend/src/knowledge/gateway/run-authorization.ts:L33-L77`).

Production sandbox secret delivery is **gateway-only**, not dotenv injection:

- `sandboxSecretMode` forbids compatibility mode outside development and otherwise defaults
  production to `gateway_only` (`backend/src/secrets/inject.ts:L137-L153`).
- In gateway-only mode decrypted values remain only as in-memory redaction values; the composed
  sandbox env, file list, and exposed names are empty (`backend/src/secrets/inject.ts:L253-L272`).
- Gateway-only materialization is a no-op, so it does not touch sandbox env, rc files, or the
  protected secret directory (`backend/src/secrets/inject.ts:L479-L489`).
- Provider credentials are always withheld from untrusted sandboxes; trusted gateway tools or the
  provider gateway resolve them server-side (`backend/src/secrets/inject.ts:L168-L193`,
  `backend/src/engines/sandbox-turn-preparation.ts:L80-L90`).
- The checked-in Compose example documents the separate provider gateway wiring
  (`deploy/compose/env.example:L28-L48`). Gateway-only is the code default when development mode is
  off: by default under `NODE_ENV=production`, or explicitly with `USEAGENT_DEV_MODE=false`
  (`backend/src/security/runtime-secrets.ts:L5-L11`). Production sets this in Compose and the backend
  image, while the self-host script sets both values (`compose.prod.yaml:L24-L29`,
  `Dockerfile.backend:L139-L142`, `infra/self-host/deploy-app.sh:L26-L34`,
  `infra/self-host/deploy-app.sh:L118-L129`).

Development compatibility mode is a separate, dev-only path that can write non-provider org
secrets as `0600` files under a `0700` directory
(`backend/src/secrets/inject.ts:L399-L476`). It must not be described as the production boundary.

## 8. Core data model

The Drizzle schema contains 74 tables: 37 domain files re-exported by
`backend/src/db/schema.ts:L1-L44`, plus Better Auth tables in
`backend/src/db/auth-schema.ts:L11-L139`. The central relations and nullability are:

```mermaid
erDiagram
  runs ||--o{ steps : "required runId"
  runs ||--o{ provider_events : "required runId"
  runs ||--o{ canonical_events : "required runId"
  runs ||--o| canonicalization_outbox : "optional one-to-one"
  runs o|--o{ commands : "nullable command.runId"
  runs ||--o| run_admissions : "optional one-to-one"
  runs ||--o{ sandbox_leases : "required runId"
  runs o|--o{ runs : "nullable parentRunId"
  projects o|--o{ runs : "nullable projectId"
  projects o|--o{ tasks : "nullable projectId"
  runs ||--o{ artifacts : "required runId"
```

Required FKs: steps (`backend/src/db/schema/runs.ts:L200-L217`), provider events
(`backend/src/db/schema/provider-events.ts:L11-L37`), canonical events
(`backend/src/db/schema/canonical.ts:L30-L53`), leases
(`backend/src/db/schema/fleet.ts:L110-L116`), and artifacts
(`backend/src/db/schema/artifacts.ts:L25-L55`). Optional relations: canonicalization outbox rows
exist only after eligible finalization (`backend/src/runs/finalize.ts:L636-L644`); command
`runId` is nullable (`backend/src/db/schema/commands.ts:L16-L29`); admission rows can be absent for
legacy/direct creates (`backend/src/fleet/admission.ts:L36-L50`); `parentRunId` and `projectId` are
nullable (`backend/src/db/schema/runs.ts:L47-L70`); task `projectId` is nullable
(`backend/src/db/schema/tasks.ts:L24-L33`).

Projects are first-class. Runs and tasks carry nullable FKs to `projects.id`, while legacy repo and
project-key strings remain compatibility/grouping metadata
(`backend/src/db/schema/runs.ts:L47-L70`, `backend/src/db/schema/tasks.ts:L24-L33`).

## 9. Engine capabilities

The UI capability map is computed, not a static provider promise. `sessionCapabilities` derives
features from the canonical engine plus provisioned resources and runtime orchestration
(`backend/src/engines/capabilities.ts:L25-L66`). Legacy aliases normalize `daytona` to `opencode`
and `claude-sdk` to `claude` (`backend/src/engines/engine-alias.ts:L1-L17`). Tests enumerate the
current capability values (`backend/src/engines/capabilities.test.ts:L1-L118`).

Do not infer live provider readiness from this map. New work also passes the engine/model readiness
gate at acceptance and again at worker dispatch (`backend/src/commands/service.ts:L366-L402`,
`backend/src/worker.ts:L502-L510`).

### Native-harness release evidence

A sandbox-provider or engine change is not releasable until evidence proves:

- registry tests select the same native protocol identity for Codex, Claude
  Code, OpenCode, and Pi on Cube, Daytona, and Box;
- each engine's lifecycle and translator tests cover native start, session
  identity, resume/reconnect, cancellation, approvals or questions where
  supported, child events, and canonical projection;
- each sandbox plugin passes its provider conformance tests; and
- live certification exercises every advertised engine/provider pair and
  records the selected sandbox provider, native protocol and session identity,
  terminal result, and cleanup result.

Missing or contradictory evidence keeps that engine/provider pair unavailable.
Certification may run outside the critical deploy path, but the product must
not advertise the pair until it passes.

## 10. Licensing inventory

| Item | Checked-in evidence |
|---|---|
| Repository license | `LICENSE` is the GNU AGPL v3.0 text. The root, backend and frontend manifests say `"license": "AGPL-3.0-only"`; the docs-site, desktop and `packages/*` manifests have no `license` field. Every manifest is `private`. |
| Contributions and commercial terms | `CLA.md` is the contributor agreement; `.github/workflows/cla.yml` asks for and records signatures. `COMMERCIAL-LICENSE.md` says a separate commercial license is available and names a contact; it carries no terms. `TRADEMARKS.md` covers the name and logo. |
| Third-party code | `NOTICE` lists every ported or vendored source with its license. Their license texts are in `third_party/licenses/`, except Beautiful UI's, which stays with its snapshot in `frontend/vendor/beautiful-ui/`. |

No package has a license of its own: there is no AGPL-core/Apache-packages split.

## 11. Operational constraints

- The backend is deployed as one process per database. The process-local delta/native/canonical
  fan-out and provider-event drain barrier are why multi-replica realtime is not currently claimed;
  production can require the boot advisory lock (`backend/src/db/single-backend.ts:L32-L50`,
  `backend/src/db/single-backend.ts:L52-L88`).
- Persist-before-publish holds for raw provider events and canonical delivery
  (`backend/src/runs/provider-events.ts:L457-L485`,
  `backend/src/runs/canonicalization-outbox.ts:L219-L228`). It does **not** make `turnStream`
  durable; that lane is intentionally ephemeral.
- Migration ordering is journal-driven. The boot path applies Drizzle migrations before recovery
  (`backend/src/index.ts:L160-L188`); new migrations must follow the repository's journal ordering.

---

Verified against `origin/main` base commit **`f79222ca`**. No external or generated architecture
artifact is required for the links in this document to resolve.
