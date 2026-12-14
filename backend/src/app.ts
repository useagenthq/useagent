import { Hono } from "hono";
import { cors } from "hono/cors";
import { ARTIFACT_FIDELITY } from "@useagent/artifact-workspace";
import { handleAuthRequest } from "./auth/routes";
import { apiKeysRoutes } from "./api-keys/routes";
import { artifactRoutes } from "./artifacts/routes";
import { internalArtifactChangeRoutes } from "./artifacts/internal-change-routes";
import { artifactStorageHealth } from "./artifacts/storage";
import { botsRoutes } from "./bots/routes";
import { botsEnabled } from "./bots/rollout";
import { capabilityCatalogRoutes } from "./capabilities/routes";
import { chatRoutes } from "./chat/routes";
import {
  deploymentInflightSnapshot,
  getRunAdmission,
  setRunAdmission,
} from "./commands/admission";
import { commandsRoutes } from "./runs/command-catalog";
import { dashboardRoutes } from "./dashboard/routes";
import { bearerAuth } from "./middleware/bearer";
import { isPublicApiPath, orgScope } from "./middleware/org";
import {
  allowDevOrg,
  env,
  githubConfigured,
  memoryConfig,
  slackConfig,
} from "./env";
import { fleetBatchRoutes } from "./fleet/batch-routes";
import { reposRoutes } from "./github/routes";
import { pullsRoutes } from "./github/pulls-routes";
import type { AppEnv } from "./http";
import { installJsonErrorHandlers } from "./http-errors";
import { integrationRoutes } from "./integrations/routes";
import { labRoutes } from "./lab/routes";
import { toolGatewayConfig } from "./knowledge/gateway/config";
import { internalChildSessionRoutes } from "./knowledge/gateway/child-session-internal-routes";
import {
  gatewayApprovalRoutes,
  internalGatewayApprovalRoutes,
} from "./knowledge/gateway/approval-routes";
import { internalApprovalRequestRoutes } from "./knowledge/gateway/approval-request-tools";
import { internalGithubRoutes } from "./knowledge/gateway/github-internal-routes";
import { approveApprovalRequestAsRunOwner } from "./knowledge/gateway/approval-requests";
import { knowledgeRoutes } from "./knowledge/routes";
import { knowledgeDraftRoutes, skillProposalRoutes } from "./learning/routes";
import { memoryRoutes } from "./memory/routes";
import { operatorRoutes } from "./operator/routes";
import { providerConnectionsRoutes } from "./provider-connections/routes";
import { codexSubscriptionRelayRoutes } from "./provider-connections/codex-subscription-relay";
import {
  catalogAccount,
  modelOfferedTo,
  providersOfferedTo,
  restrictedProviders,
} from "./provider-gateway/provider-accounts";
import { deploymentProvidedProviders } from "./provider-gateway/provider";
import { projectsRoutes } from "./projects/routes";
import {
  currentReleaseFingerprint,
  isClientReleaseCompatible,
} from "./release";
import { runnerBridgeRoutes } from "./runners/bridge";
import { runnerLinkRoutes, runnerRegistryProxyRoutes } from "./runners/link";
import { runnerConfigBlock } from "./runners/policy";
import { runnerRoutes } from "./runners/routes";
import { sandboxPreferenceRoutes } from "./sandboxes/preference-routes";
import { userComputersEnabled } from "./sandboxes/binding";
import { schedulesRoutes } from "./schedules/routes";
import { internalAutomationRoutes } from "./schedules/internal-routes";
import { secretsRoutes } from "./secrets/routes";
import { skillImportRoutes } from "./skills/import-routes";
import { skillsRoutes } from "./skills/routes";
import { spendRoutes } from "./runs/spend-routes";
import { sandboxMinutesRoutes } from "./runs/sandbox-minutes-routes";
import { desktopProxyRoutes } from "./runs/desktop-proxy";
import { fleetRoutes } from "./runs/fleet-routes";
import { runFeedbackRoutes } from "./runs/feedback-routes";
import { verificationProofRoutes } from "./runs/verification-proof-routes";
import { createOperatorRoutes } from "./runs/operator-routes";
import { portProxyRoutes } from "./runs/port-proxy";
import { parsePreviewViewPath } from "./runs/preview-capability";
import { registerRunResendRoute } from "./runs/resend-route";
import { handleRunCreate, runsRoutes } from "./runs/routes";
import { terminalRoutes } from "./runs/terminal";
import { threadRelationshipRoutes } from "./runs/thread-relationship-routes";
import {
  configuredEngineReadiness,
  configuredUserFacingEngines,
  engineModelsForConfiguredEngines,
  engineModelsForReadyEngines,
  readyUserFacingEngines,
} from "./runs/engine-readiness";
import { freeModelLane } from "./runs/free-model-lane";
import {
  respondToManualRefresh,
  type FreeModelQualifier,
} from "./runs/free-model-qualifier-worker";
import { productChildThreadsEnabled } from "./runs/thread-relationship-switch";
import { resolveSession } from "./auth/session";
import { tasksRoutes } from "./tasks/routes";
import { teamRoutes } from "./team/routes";
import { uploadRoutes } from "./uploads/routes";
import { wikiGenRoutes } from "./wiki-gen/routes";
import { pumpThread, signalCancel } from "./worker";
import { slackEnabled, slackRoutes } from "./slack";

type CreateAppOptions = {
  getFreeModelQualifier?: () => FreeModelQualifier | null;
};

let resendRouteRegistered = false;

export function createApp(options: CreateAppOptions = {}) {
  const app = new Hono<AppEnv>();
  installJsonErrorHandlers(app, "api");

  // CORS for the frontend, with credentials so cookie sessions flow when the
  // browser calls the backend directly (the Next dev proxy is same-origin). A
  // sandbox preview view answers its opaque-origin page itself (preview-capability.ts).
  const frontendCors = cors({
    origin: env.FRONTEND_ORIGIN,
    credentials: true,
    allowHeaders: ["Content-Type", "Authorization", "x-useagent-client-release"],
    exposeHeaders: ["x-useagent-release-fingerprint", "x-useagent-api-compat"],
    allowMethods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
  });
  app.use("/api/*", (c, next) => (parsePreviewViewPath(c.req.path) ? next() : frontendCors(c, next)));

  app.use("/api/*", async (c, next) => {
    const release = currentReleaseFingerprint();
    c.header("x-useagent-release-fingerprint", release.fingerprint);
    c.header("x-useagent-api-compat", release.apiCompat);
    if (
      ["POST", "PUT", "PATCH", "DELETE"].includes(c.req.method) &&
      !isClientReleaseCompatible(c.req.header("x-useagent-client-release"), release.fingerprint)
    ) {
      return c.json(
        {
          error: "frontend_release_mismatch",
          release,
        },
        409,
      );
    }
    return next();
  });

  // API-key bearer lane (fail CLOSED), BEFORE session/public resolution. A request
  // carrying `Authorization: Bearer uak_...` is authenticated against a stored hash
  // and gated by a deny-by-default route allowlist (middleware/bearer.ts): a valid
  // key reaches only run dispatch + read paths, an unknown/revoked key or an
  // off-allowlist route is 401. A request WITHOUT such a header passes straight
  // through untouched, so cookie sessions and the self-authenticating internal
  // bearer routes below are unaffected.
  app.use("/api/*", bearerAuth);

  // Universal auth adapter (fail CLOSED by default). Every /api/* request is
  // org-session scoped UNLESS its prefix self-authenticates or is public
  // (isPublicApiPath). A NEW router therefore needs no auth wiring to be
  // protected - forgetting `.use(orgScope)` no longer leaves it open, it just
  // runs behind the adapter. orgScope is idempotent (a bearer-resolved org is a
  // no-op here), so the per-router guards that remain are free defense-in-depth.
  // This runs before every mounted route below.
  app.use("/api/*", async (c, next) => {
    if (isPublicApiPath(c.req.path)) return next();
    return orgScope(c, next);
  });

  app.get("/api/health", async (c) => {
    const storage = await artifactStorageHealth();
    if (!storage.ok) return c.json({ status: "unhealthy", artifact_storage: storage.error }, 503);
    return c.json({ status: "ok" });
  });
  app.route("/api/internal/artifact-changes", internalArtifactChangeRoutes);
  app.route("/api/internal/automation", internalAutomationRoutes);
  app.route("/api/internal/child-sessions", internalChildSessionRoutes);
  app.route("/api/internal/gateway-approval/consume", internalGatewayApprovalRoutes);
  app.route("/api/internal/gateway-approval-requests", internalApprovalRequestRoutes);
  app.route("/api/internal/github-operations", internalGithubRoutes);
  app.route("/api/internal/codex-relay", codexSubscriptionRelayRoutes);
  // A developer's machine as a sandbox provider: the runner's outbound link
  // (runner-token authenticated, see runners/link.ts) and the org-scoped
  // enrolment, listing and policy routes.
  app.route("/api/internal/runners", runnerLinkRoutes);
  app.route("/api/internal/runners", runnerBridgeRoutes);
  app.route("/api/runners", runnerRoutes);
  app.route("/api/team", teamRoutes);
  // The sandbox image, served to runners under the standard registry API.
  app.route("/", runnerRegistryProxyRoutes);
  app.route("/api/threads", threadRelationshipRoutes);
  // Loopback-only operator dispatch bridge (see runs/operator-routes.ts): lets
  // the release-lane parity canary run turns IN THIS PROCESS so the codex relay
  // rendezvous works. Secret-authenticated; proxied requests are rejected.
  app.route(
    "/api/internal/operator",
    createOperatorRoutes({
      getAdmission: getRunAdmission,
      setAdmission: setRunAdmission,
      deploymentInflight: deploymentInflightSnapshot,
      pump: pumpThread,
      cancel: signalCancel,
      approveGatewayRequest: approveApprovalRequestAsRunOwner,
      admitReleaseParity: (c, body, expectedSandbox) =>
        handleRunCreate(c, { body, origin: "internal:eval", expectedSandbox }),
    }),
  );

  // Public client config — what the frontend needs to render auth affordances
  // (which social providers are enabled) without exposing any secret. `allowDevOrg`
  // lets the UI reflect that unauthenticated dev access is currently open.
  // `capabilities` are honest config-gated booleans (a name is NOT a secret) so
  // surfaces like /agent/plugins can show what is actually wired vs not.
  app.get("/api/config", async (c) => {
    // Configured engines stay discoverable even while a provider needs attention;
    // the additive readiness map explains why without weakening the fail-closed
    // POST /api/runs dispatch gate. mock/daytona/claude-sdk remain internal aliases.
    const engines = readyUserFacingEngines();
    const configuredEngines = configuredUserFacingEngines();
    const engineReadiness = configuredEngineReadiness();
    // This route is public, so the reader is whoever the session says, or nobody:
    // a provider PROVIDER_ACCOUNTS restricts shows only to the accounts it lists.
    const account = restrictedProviders().size > 0
      ? (await resolveSession(c.req.raw.headers).catch(() => null))?.user.email ?? null
      : null;
    const offered = new Set<string>(providersOfferedTo(account));
    const models = engineModelsForReadyEngines(process.env, account);
    const configuredModels = engineModelsForConfiguredEngines(process.env, account);
    return c.json({
      auth: "better-auth",
      allowDevOrg: allowDevOrg(),
      release: currentReleaseFingerprint(),
      engines,
      configuredEngines,
      engineReadiness,
      models,
      configuredModels,
      // Which vendor the sandboxes come from is the operator's business and is
      // served by /api/operator/sandbox; everyone else reads "Cloud".
      sandbox: { userComputers: userComputersEnabled() },
      // What a runner must speak and boot to lend this deployment a machine.
      runner: runnerConfigBlock(),
      // Per model provider this reader is offered: served from this deployment's own key (a name, never a value).
      providers: Object.fromEntries(Object.entries(deploymentProvidedProviders()).filter(([provider]) => offered.has(provider))),
      offeredProviders: [...offered],
      // The product tool families a gateway process advertises follow this
      // answer, so a gateway booted with different flags cannot silently drop
      // child-session or bot-handoff tools (knowledge/gateway/product-flags).
      product: { childThreads: productChildThreadsEnabled(), bots: botsEnabled(null) },
      capabilities: {
        github: githubConfigured(),
        slack: slackConfig() !== null,
        memory: memoryConfig() !== null,
        toolGateway: toolGatewayConfig() !== null,
      },
      // Honest per-format editing fidelity, from the shared artifact-workspace
      // source of truth so the API and the UI never disagree about what a
      // canonical companion actually preserves (or that uploaded PDF import is off).
      artifacts: { fidelity: ARTIFACT_FIDELITY },
    });
  });

  // Manual Free-lane refresh (the picker's "Refresh free models" affordance).
  // Org-session authed by the universal adapter (NOT in the public allowlist).
  // Runs a qualifier tick now: the catalog is discovered before this responds
  // (bounded: a tick held behind the admission lock answers 202 pending), the
  // probe runs it queues finish in the background and publish on their own. A
  // process-global cool-down protects OpenRouter and the probe budget (the lane
  // is deployment-wide, so one refresh serves every org). Always returns the
  // current manifest so the picker can swap its list in place.
  app.post("/api/config/models/refresh", async (c) => {
    const response = await respondToManualRefresh(
      options.getFreeModelQualifier?.() ?? null,
    );
    const account = await catalogAccount(c.get("userId"));
    return c.json({
      ...response.body,
      free: freeModelLane().filter((model) => modelOfferedTo("opencode", model, account)),
      models: engineModelsForReadyEngines(process.env, account),
      configuredModels: engineModelsForConfiguredEngines(process.env, account),
    }, response.status);
  });

  // Better Auth owns login, sessions, and organization membership.
  app.on(["GET", "POST"], "/api/auth/*", (c) => handleAuthRequest(c.req.raw, c.env));

  // Lightweight Chat (#122): a NO-SANDBOX conversational surface at /. Streams a
  // model completion directly (OpenRouter), augmented with read-only retrieval
  // (org knowledge + published wiki + team memory). Org-scoped; inert without
  // OPENROUTER_API_KEY (503). Distinct from /api/runs (which spins sandboxes).
  app.route("/api/chat", chatRoutes);
  app.route("/api/lab", labRoutes);
  app.route("/api/operator", operatorRoutes);

  if (!resendRouteRegistered) {
    registerRunResendRoute(runsRoutes); // Lives outside runs/routes.ts, which is at its size cap.
    resendRouteRegistered = true;
  }
  app.route("/api/runs", runsRoutes);
  app.route("/api/spend", spendRoutes);
  app.route("/api/sandbox-minutes", sandboxMinutesRoutes);
  app.route("/api/sandbox-preference", sandboxPreferenceRoutes);
  app.route("/api/capabilities", capabilityCatalogRoutes);
  // Session-authenticated human approval minting. This stays on the product API;
  // the sandbox-reachable gateway can only consume the resulting exact capability.
  app.route("/api/gateway/approvals", gatewayApprovalRoutes);
  // Durable run artifacts. The backend owns the immutable bytes and authorization;
  // browsers and connector deliveries resolve the same artifact id.
  app.route("/api/artifacts", artifactRoutes);
  // User-selected files are durable before a run exists, then atomically claimed
  // during command acceptance and materialized into the isolated sandbox.
  app.route("/api/uploads", uploadRoutes);
  // Interactive terminal WS bridge (browser xterm ⇄ sandbox PTY). Mounted before
  // nothing — separate router so the SSE/step routes stay untouched.
  app.route("/api/runs", terminalRoutes);
  // In-app feedback on a run: stored, then a Slack notice through the outbox.
  app.route("/api/runs", runFeedbackRoutes);
  // Thread-scoped verification proof records attached to agent pull requests.
  app.route("/api/runs", verificationProofRoutes);
  // Same-origin bridge to a thread's opencode server for the embedded "Live" tab
  // (frontend/public/opencode-app). Injects the Daytona preview token, streams
  // SSE through untouched.
  // Same-origin bridge to a thread's noVNC desktop for the "Desktop" tab — proxies
  // noVNC's static app over HTTP and its RFB WebSocket, injecting the Daytona
  // preview token on both (shares the `websocket` handler above).
  app.route("/api/desktop-proxy", desktopProxyRoutes);
  app.route("/api/port-proxy", portProxyRoutes);
  // Real GitHub repository list for the New Task composer's repo picker. The
  // backend-held token stays server-side; unconfigured → {configured:false}.
  app.route("/api/repos", reposRoutes);
  // Real open pull requests across the org's accessible repos - powers the
  // /review page. Org-scoped; the GitHub token stays server-side. Unconfigured →
  // {configured:false}; a failed fetch → {configured:true, error}.
  app.route("/api/pulls", pullsRoutes);
  // Real "Limits" numbers for the workspace: per-model token/cost burn today +
  // the org's live Daytona sandbox footprint. Org-scoped; no keys to the client.
  app.route("/api/fleet", fleetRoutes);
  app.route("/api/fleet/batches", fleetBatchRoutes);
  app.route("/api/dashboard", dashboardRoutes);
  // skill import from the org's GitHub repos (scan + import). Mounted
  // before /api/skills so the /import subtree resolves to its own routes.
  app.route("/api/skills/import", skillImportRoutes);
  // Learning lane (item 6): human-gated skill revision proposals. Mounted before
  // /api/skills so the /proposals subtree resolves to its own routes.
  app.route("/api/skills/proposals", skillProposalRoutes);
  app.route("/api/skills", skillsRoutes);
  // Native task manager - durable, org-scoped tasks grouped per project (repo
  // full_name or free label) and rendered as a Kanban board. Agents create/update
  // tasks mid-run through the knowledge gateway; they outlive the run.
  app.route("/api/tasks", tasksRoutes);
  app.route("/api/projects", projectsRoutes);
  app.route("/api/automations", schedulesRoutes);
  // Backward-compatible alias for sessions and frontend bundles created before
  // the product surface was renamed to Automations.
  app.route("/api/schedules", schedulesRoutes);
  app.route("/api/bots", botsRoutes);
  // Org Secrets — encrypted named secrets injected as env vars into the per-thread
  // sandbox at boot. Org-scoped; values are write-only at this boundary (set/delete
  // only, never returned). See src/secrets/*.
  app.route("/api/secrets", secretsRoutes);
  // Org API keys - long-lived bearer credentials for local-to-cloud run dispatch.
  // SESSION AUTH ONLY (a bearer key cannot mint or revoke keys); the plaintext
  // secret is shown once at creation and only its hash is stored. See
  // src/api-keys/* and the bearer lane in src/middleware/bearer.ts.
  app.route("/api/api-keys", apiKeysRoutes);
  // User-scoped provider credentials. Values are encrypted at rest and write-only
  // over HTTP; trusted backend consumers use src/provider-connections/service.ts.
  app.route("/api/provider-connections", providerConnectionsRoutes);
  // Tenant-owned SaaS connections. Native GitHub/Slack remain managed adapters;
  // optional long-tail backends stay behind the provider-neutral lifecycle.
  app.route("/api/integrations", integrationRoutes);
  // Learning lane (item 4): reviewable knowledge drafts from high-value runs.
  // Mounted before /api/knowledge so the /drafts subtree resolves to its own routes.
  app.route("/api/knowledge/drafts", knowledgeDraftRoutes);
  app.route("/api/knowledge", knowledgeRoutes);
  // Repo-wiki generator: POST /api/wiki/generate clones an offered repo and lands
  // a per-page architecture wiki as org-scoped published documents + immutable
  // revisions (searchable via knowledge_search). Org-scoped; regeneration diffs
  // against prior revisions. Inert without OPENROUTER_API_KEY (503).
  app.route("/api/wiki", wikiGenRoutes);
  // Memory Hub — human control surface over the team-memory pools (browse/search/
  // correct/delete), the capture outbox (inspect + manual recovery), and the
  // retrieval ledger. Org-scoped; memory transport credentials stay server-side.
  app.route("/api/memory", memoryRoutes);
  // Slash-command catalog for the pre-session picker: the latest catalog a native
  // session of this org advertised for the chosen engine, read from the durable
  // canonical stream. Powers "/" autocomplete on the New Task composer.
  app.route("/api/commands", commandsRoutes);
  if (slackEnabled()) app.route("/api/slack", slackRoutes);

  return app;
}
