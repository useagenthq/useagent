import { websocket } from "hono/bun";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { startEmailConnector } from "./connectors/email";
import { client, db } from "./db/client";
import {
  connectorEmailConfig,
  env,
  primaryOrgId,
} from "./env";
import { spendAllowanceDefaultUsd } from "./runs/spend";
import { recoverStaleRuns, startReconcileLoop } from "./runs/recovery";
import {
  reconcileFleetOnBoot,
  startFleetReconciler,
} from "./fleet/reconciler";
import { pumpThread, signalCancel } from "./worker";
import { runnerRegistry } from "./runners/registry";
import { sweepFormerMembers } from "./security/membership-ended";
import { startScheduler } from "./schedules/scheduler";
import { startCaptureDelivery } from "./memory/capture-outbox";
import { resetStuckLearning, startLearningOutbox } from "./learning/learning-outbox";
import { sandboxProvider, sandboxProviderApiKey, sandboxProviderKind } from "./sandboxes/provider";
import {
  resetStuckCanonicalization,
  startCanonicalizationOutbox,
} from "./runs/canonicalization-outbox";
import { startCodeIndex } from "./context/code/index-sweep";
import { seedDev } from "./seed";
import { startSkillsResync } from "./skills/resync";
import { slackEnabled, startSlackOutbox, syncSlackWorkspaceBindings } from "./slack";
import { enforceSingleBackend } from "./db/single-backend";
import {
  cubeRuntimeWarmPoolSize,
  startCubeWarmPool,
} from "./sandboxes/cube-warm-pool";
import { providerGatewaySandboxLabels } from "./provider-gateway/sandbox-config";
import {
  RUNTIME_CUBE_WARM_POOL_NAME,
  RUNTIME_GENERATION,
  RUNTIME_GENERATION_LABEL,
} from "./engines/runtime-environment";
import { prewarmRuntimeEnvironmentAccess } from "./engines/runtime-environment-client";
import { operatorEnv } from "./engines/runtime-env";
import { prewarmRuntimeProviderBridge } from "./engines/runtime-provider-bridge";
import { prewarmCodexServices } from "./engines/codex-subscription-runtime";
import { engineAuthMode } from "./runs/engine-auth-mode";
import { cleanupRepositoryScratch } from "./wiki-gen/clone";
import { startFreeModelLanePruner } from "./runs/free-model-lane-prune";
import { freeModelLaneCache } from "./runs/free-model-lane";
import {
  freeModelQualifierEnabled,
  hydrateFreeModelLaneFromRegistry,
  QUALIFIER_ADMISSION_WAIT_MS,
  startFreeModelQualifierWorker,
  startFreeModelRegistryHydrator,
  type FreeModelQualifier,
} from "./runs/free-model-qualifier-worker";
import {
  createInternalOpenCodeQualificationDriver,
} from "./runs/free-model-qualification-driver";
import { acceptInternalRunCommand } from "./commands/service";
import { latestProviderGatewayOutcome } from "./provider-gateway/audit";
import { resolveProviderCredential } from "./provider-gateway/credentials";
import { acceptRunCancel } from "./commands/cancel";
import {
  getRunAdmissionWithin,
} from "./commands/admission";
import { getRunWithSteps } from "./runs/repo";
import { startUploadCleanup } from "./uploads/cleanup";
import { ensureCanonicalExecutionTranscriptIndexForBoot } from "./db/online-indexes/canonical-execution-transcript";
import { configureProductChildPump } from "./runs/child-session-pump";
import { assertThreadRelationshipConfig, threadRelationshipsEnabled } from "./runs/thread-relationship-switch";
import { repairEligiblePublicRootThreadRelationships } from "./runs/thread-relationship-repo";
import { assertArtifactStorageWritable } from "./artifacts/storage";
import { installProcessFaultHandlers } from "./process-faults";
import { createApp } from "./app";

// Acquire the per-database singleton before ANY shared-state mutation. In strict
// production mode an unavailable/contended lock fails boot closed, so a duplicate
// process cannot migrate or recover another backend's database first.
// Only as the process entry: suites import this module in-process and keep bun test's own reporting.
if (import.meta.main) installProcessFaultHandlers();
assertThreadRelationshipConfig();
const singleBackendHeld = await enforceSingleBackend();
// Artifact bytes must be writable before any run can publish; a missing mount
// fails boot here rather than surfacing as EROFS inside a run.
await assertArtifactStorageWritable();

// A process crash can strand temporary private checkouts on the disk-backed
// scratch mount. With the single-backend lock held, no live clone belongs to
// another backend, so startup can safely remove only our exact temp prefixes.
if (singleBackendHeld) {
  const scratchCleanup = await cleanupRepositoryScratch();
  if (scratchCleanup.removed > 0) {
    console.log(`[boot] repository scratch cleanup — ${scratchCleanup.removed} stale directories removed`);
  }
  for (const failure of scratchCleanup.failures) {
    console.error(`[boot] repository scratch cleanup failed: ${failure}`);
  }
}

// Apply committed Drizzle migrations BEFORE anything reads or seeds the schema,
// so a fresh clone (or a fresh database) boots with the tables in place. The
// migrator is idempotent — already-applied migrations are skipped. Path is
// resolved from this module so cwd doesn't matter.
await migrate(db, { migrationsFolder: `${import.meta.dir}/../drizzle` });
if (threadRelationshipsEnabled()) {
  await repairEligiblePublicRootThreadRelationships();
}

// READ serves child transcripts from the canonical execution identity lookup.
// The large online index is managed separately from transactional migrations;
// fail boot closed in READ rather than silently serving an unindexed scan.
await ensureCanonicalExecutionTranscriptIndexForBoot();

// Hydrate the synchronous model-policy cache from the last published Free-lane
// generation before serving config; the hydrator then follows it every minute.
await hydrateFreeModelLaneFromRegistry();
startFreeModelRegistryHydrator();
// Drop Free-lane models OpenRouter stopped serving, hourly, with or without the qualifier.
startFreeModelLanePruner();
configureProductChildPump(pumpThread);

// Reconcile the restricted gateway role's grants on EVERY boot: a migration
// that adds a gateway-written table ships its grant in the same commit (see
// db/gateway-grants.ts for the incident class this kills).
// Knowledge owns three lazily-created tables outside Drizzle. The privileged
// backend must create them before a present restricted role receives grants;
// otherwise the first boot permanently skips that capability.
const { ready: prepareKnowledgeSchema } = await import("./knowledge/store");
await prepareKnowledgeSchema();
const { applyGatewayGrants } = await import("./db/gateway-grants");
await applyGatewayGrants(client, { strict: process.env.NODE_ENV === "production" });

// Idempotent boot seeding: dev org/user/member only. No demo content — the
// Knowledge and Skills surfaces start empty and fill with real records.
await seedDev();

// Fleet boot reconciliation (HA Stage A): the process that held every active
// sandbox lease is gone, so release them all (capacity zeroed) and unbind
// non-terminal admissions BEFORE recovery re-pumps threads — so a re-dispatched
// run mints a fresh lease and the queue never double-counts a dead reservation.
const fleetBoot = await reconcileFleetOnBoot();
// Enrolled machines are known from boot (offline until they say hello) so a
// recorded local sandbox resolves to its runner; the sweeper retires links
// whose heartbeats stopped.
const knownRunners = await runnerRegistry.load();
if (knownRunners > 0) console.log(`[boot] ${knownRunners} enrolled runner${knownRunners === 1 ? "" : "s"} known`);
runnerRegistry.startSweeper();
if (
  fleetBoot.releasedLeases > 0 ||
  fleetBoot.resetAdmissions > 0 ||
  fleetBoot.syncedTerminal > 0
) {
  console.log(
    `[boot] fleet recovery — ${fleetBoot.releasedLeases} leases released, ` +
      `${fleetBoot.resetAdmissions} admissions re-queued, ` +
      `${fleetBoot.syncedTerminal} synced terminal`,
  );
}

// Recover orphaned runs from a previous (unclean) shutdown: reconcile the ones
// whose native opencode session actually finished server-side, fail the rest
// with an honest resumable summary. One-shot, self-bounded — never hangs boot.
const recovery = await recoverStaleRuns();
if (
  recovery.reconciled > 0 ||
  recovery.failed > 0 ||
  recovery.redispatched > 0 ||
  recovery.parked > 0
) {
  console.log(
    `[boot] command-lane recovery — ${recovery.reconciled} reconciled, ` +
      `${recovery.failed} failed, ${recovery.redispatched} re-dispatched, ` +
      `${recovery.parked} parked for re-probe`,
  );
}

// Turns of people who left while no process was here: a queued one would hold its place in the queue until
// its turn came. After the recovery above, which takes every dispatched turn for one of the last process's.
void sweepFormerMembers({ atStart: true });

// Canonicalization-outbox boot recovery: a crash mid-translate strands a
// `translating` row. Reset it to `pending` so the worker retries — SAFE because
// canonicalization is an idempotent full replace while still provisional.
const canonReset = await resetStuckCanonicalization();
if (canonReset > 0)
  console.log(`[boot] canonicalization recovery — ${canonReset} stuck rows re-armed`);

// Learning-outbox boot recovery: a crash mid-build strands a `processing` row.
// Reset it to `pending` so the worker retries — SAFE because candidate building
// is idempotent (one draft per run).
const learningReset = await resetStuckLearning();
if (learningReset > 0)
  console.log(`[boot] learning recovery — ${learningReset} stuck rows re-armed`);

let freeModelQualifier: FreeModelQualifier | null = null;
const app = createApp({ getFreeModelQualifier: () => freeModelQualifier });
spendAllowanceDefaultUsd(); // boot-time validation of SPEND_ALLOWANCE_USD against the ledger ceiling (logged once)

// Always-on scheduler loop (60s tick). Harmless when no schedule is enabled —
// Automations default disabled, so nothing auto-fires until a human turns it on.
startScheduler();

// Durable full-agent Free-model qualification: on by default, FREE_MODEL_QUALIFIER=off
// is the kill switch. Discovery runs every tick; probe runs need an organization
// to own them (FREE_MODEL_QUALIFIER_ORG_ID, else the deployment's primary
// organization) and are low priority. Admission is checked every tick and
// before every probe, so deployment drain/close cannot start qualification traffic.
if (freeModelQualifierEnabled()) {
  const qualifierOrgId = process.env.FREE_MODEL_QUALIFIER_ORG_ID?.trim() || primaryOrgId();
  if (!qualifierOrgId) {
    console.warn(
      "[free-model-qualifier] no organization owns qualification runs (set USEAGENT_PRIMARY_ORG_ID); discovery only",
    );
  }
  const driver = qualifierOrgId
    ? createInternalOpenCodeQualificationDriver(
        { orgId: qualifierOrgId },
        {
          accept: acceptInternalRunCommand,
          pump: pumpThread,
          read: getRunWithSteps,
          cancel: async (orgId, runId) => {
            const outcome = await acceptRunCancel({ orgId, actorId: null, runId });
            if (outcome.status === "accepted" || outcome.status === "already") {
              signalCancel(runId, "Model qualification timed out");
              await pumpThread(outcome.threadId);
            }
          },
          admission: () => getRunAdmissionWithin(QUALIFIER_ADMISSION_WAIT_MS),
          lastUpstream: latestProviderGatewayOutcome,
        },
      )
    : null;
  freeModelQualifier = startFreeModelQualifierWorker({
    driver,
    // Probe runs spend the probe organization's own stored OpenRouter key, never
    // the deployment's; without one the lane discovers but does not probe.
    probeCredential: qualifierOrgId
      ? async () => (await resolveProviderCredential(qualifierOrgId, "openrouter")) !== null
      : undefined,
    adoptPublishedLane: (state) => freeModelLaneCache.adoptRegistryLane(state.currentModelIds),
  });
}

// Abandoned pre-run uploads expire after 24h. Reclaim only their metadata;
// content-addressed bytes may still be referenced by another durable record.
startUploadCleanup();

// Periodic GitHub skill resync — keeps the org's .claude/skills SKILL.md files
// flowing into the catalog without manual per-repo imports. OFF by default:
// only when SKILLS_RESYNC_INTERVAL_MIN is set does it sweep (serial, paced,
// bounded), reusing the manual import's source-keyed idempotent upsert.
startSkillsResync();

// Periodic repository CODE indexer - projects org-approved repos' docs, config,
// domains, symbols, and manifests into context_index as kind="code" so terms that
// live only in code (e.g. `yofix`) become searchable evidence. OFF by default:
// only when CODE_INDEX_INTERVAL_MIN is set does it sweep (serial, paced, bounded,
// unchanged-HEAD short-circuit so a restart never full-rescans).
startCodeIndex();

// Memory capture-outbox delivery loop (15s tick). Delivers each completed run's
// queued outcome to team memory with retry/backoff/dead-letter; harmless when
// memory is disabled (deliverTeamMemory no-ops). AT-MOST-once (crash-orphaned
// `delivering` rows await manual inspection, never auto-retried).
startCaptureDelivery();

// Canonical-lane outbox delivery loop (1s tick). Drains
// each settled run's enqueued canonicalization: translates the native source to
// canonical events with a source-watermark stability check, replaces provisional
// rows, and marks `complete` only when the whole source was translated. Harmless
// when nothing is due; multi-instance safe (FOR UPDATE SKIP LOCKED claim).
startCanonicalizationOutbox();

// Learning-outbox delivery loop (15s tick, self_improving 6.1). Builds each
// completed non-internal run's evidence-backed learning candidate off the intent
// enqueued IN the finalization transaction — retry/backoff/dead-letter, and it
// never fails an already-completed run. The verified-outcome gate (6.4) runs at
// build time, so an unverified completion is a clean skip, not a candidate.
startLearningOutbox();

// Adaptive post-boot reconciler (#63, 15s tick). Re-probes runs PARKED by boot
// recovery (native session may still be finishing after a fast restart): adopts
// the finished session, honest-fails after the ~5min budget. Single-flight;
// harmless when nothing is parked.
startReconcileLoop();

// Fleet capacity reconciler (HA Stage A, 5s tick). Heartbeats live leases,
// reclaims + provider-GCs expired ones (crashed workers), and admits durably-
// queued work as capacity frees. Single-flight with a watchdog; DB-backed so it
// survives restarts. The durable queue + leases make "accepted" mean "persisted
// as queued", not "started instantly". FLEET_RECONCILER_AUTOSTART=0 disables the
// background loop (the unit suite drives admission explicitly).
if (process.env.FLEET_RECONCILER_AUTOSTART !== "0") startFleetReconciler();

const cubeRuntimePoolTarget = cubeRuntimeWarmPoolSize();
const cubeRuntimeTemplate = operatorEnv(
  process.env,
  "RUNTIME_CUBE_TEMPLATE_ID",
  "T3_CUBE_TEMPLATE_ID",
)?.trim();
if (sandboxProviderKind() === "cube" && cubeRuntimePoolTarget && cubeRuntimeTemplate) {
  const apiKey = sandboxProviderApiKey();
  const autoStopInterval = Number(process.env.SANDBOX_AUTO_STOP_MIN ?? 30);
  const autoDeleteInterval = Number(process.env.SANDBOX_AUTO_DELETE_MIN ?? 4320);
  startCubeWarmPool({
    name: RUNTIME_CUBE_WARM_POOL_NAME,
    provider: sandboxProvider(apiKey),
    size: cubeRuntimePoolTarget,
    requireDesktop: false,
    createOptions: {
      snapshot: cubeRuntimeTemplate,
      labels: {
        ...providerGatewaySandboxLabels(`warm-pool:${RUNTIME_GENERATION}`),
        [RUNTIME_GENERATION_LABEL]: RUNTIME_GENERATION,
      },
      autoStopInterval,
      autoDeleteInterval,
    },
    warmRuntime: async (sandbox, signal) => {
      const runtimePrewarmEnv = { ...process.env, RUNTIME_ENVIRONMENT_ENABLED: "true" };
      await prewarmRuntimeProviderBridge(sandbox, runtimePrewarmEnv);
      await prewarmRuntimeEnvironmentAccess(sandbox, signal);
      // A new thread's first subscription Codex turn finds its services up; a
      // failure here only leaves them to that turn, as without the pool.
      if (engineAuthMode("codex") !== "provider_gateway") {
        await prewarmCodexServices(sandbox).catch((error: unknown) => {
          console.warn(`[cube-warm-pool:${RUNTIME_CUBE_WARM_POOL_NAME}] Codex services not pre-warmed`, error);
        });
      }
    },
  });
  console.log(
    `[cube-warm-pool:${RUNTIME_CUBE_WARM_POOL_NAME}] target=${cubeRuntimePoolTarget} template=${cubeRuntimeTemplate}`,
  );
}

// Slack adapter: mounted when the shared App signing secret is configured.
// Workspace bot tokens resolve from encrypted OAuth connections; a global bot
// token is a named single-workspace legacy fallback only. Handles the Events
// API at POST /api/slack/events, and starts
// the durable outbox relay (boot recovery of undelivered replies + retry loop).
// Workspace -> org/user bindings from SLACK_WORKSPACE_BINDINGS are upserted here
// (ingress fails closed for workspaces with no mapping).
if (slackEnabled()) {
  await syncSlackWorkspaceBindings();
  startSlackOutbox();
  console.log("[slack] adapter enabled — POST /api/slack/events (durable outbox)");
}

// Email connector: mounted only when CONNECTOR_EMAIL_NOTIFY (all|failed) + a
// from/to are set (env-gated). Watches every run completion and delivers a
// digest per policy; CONNECTOR_EMAIL_DRYRUN=true logs the payload instead.
const emailConnector = connectorEmailConfig();
if (emailConnector) {
  startEmailConnector(emailConnector);
  console.log(
    `[connectors] email enabled — notify=${emailConnector.notify}${
      emailConnector.dryRun ? " (dry-run)" : ""
    }`,
  );
}

console.log(`[useagent] backend listening on http://localhost:${env.PORT}`);

export default {
  hostname: process.env.USEAGENT_BIND_HOST ?? "127.0.0.1",
  port: env.PORT,
  fetch: app.fetch,
  // Bun WebSocket handler for the terminal bridge (hono/bun upgradeWebSocket).
  websocket,
  // Long-held requests are legitimate here: the Live tab's prompt POST stays
  // open for a whole engine turn on the thread stream. Bun's 10s default
  // idle timeout kills them ("Failed to fetch" in opencode's composer); 255s
  // is Bun's maximum. Turns longer than that keep running server-side — only
  // the embed's request errors.
  idleTimeout: 255,
  // Keep the absolute socket-level ceiling just above the 25 MB upload limit;
  // JSON-heavy routes enforce much smaller per-route bounds before parsing.
  maxRequestBodySize: 32 * 1024 * 1024,
};
