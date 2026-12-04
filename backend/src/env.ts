/**
 * Environment configuration. Bun auto-loads `.env`; everything is read from
 * `process.env` with dev-friendly defaults so the server boots with zero setup.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import { ENGINE_IDS, type EngineId } from "./db/schema";
import { DEV_ORG_ID } from "./dev-org";
import {
  authSecretMaterial,
  runtimeDevModeEnabled,
} from "./security/runtime-secrets";

const DEFAULT_FRONTEND_ORIGIN = "http://localhost:3400";

/**
 * Dev mode gates every fail-OPEN behavior in the app: the seeded dev-org
 * fallback for unauthenticated requests (middleware/org.ts), the insecure
 * default auth secret (below), and the store-a-stub-on-LLM-failure path
 * (knowledge/ingest.ts). It defaults to true UNLESS NODE_ENV is "production";
 * an explicit USEAGENT_DEV_MODE always wins. Evaluated per call so tests can flip
 * it at runtime without a fresh process.
 */
export function devModeEnabled(): boolean {
  return runtimeDevModeEnabled();
}

/**
 * Whether the seeded dev-org fallback for unauthenticated requests is allowed
 * (middleware/org.ts). Dedicated production switch, independent of the broader
 * dev-mode toggles: set `ALLOW_DEV_ORG=0` to force real auth on every domain
 * route even in dev. Default follows {@link devModeEnabled} so nothing breaks
 * today (ON in dev, OFF in production). Read per call so a deploy can flip it.
 */
export function allowDevOrg(): boolean {
  const flag = process.env.ALLOW_DEV_ORG;
  if (flag !== undefined) return flag === "1" || flag === "true";
  return devModeEnabled();
}

/** Whether accounts can be created by the people who want them: the deployment
 * opened sign-up (below), or this is development. A production process without
 * the switch always fails closed even if USEAGENT_DEV_MODE was accidentally left on. */
export function selfSignupEnabled(
  source: Record<string, string | undefined> = process.env,
): boolean {
  if (openSignupConfig(source)) return true;
  if ((source.NODE_ENV ?? "development") === "production") return false;
  return runtimeDevModeEnabled(source);
}

export interface OpenSignupConfig {
  /** Email domains admitted, lowercased without the "@"; empty means any. */
  readonly domains: readonly string[];
  /** A shared code typed on the sign-up card; empty means none is asked for. */
  readonly inviteCode: string;
}

export function signupSwitchOn(source: Record<string, string | undefined> = process.env): boolean {
  const value = source.SIGNUP_OPEN?.trim();
  return value === "1" || value === "true";
}

/**
 * Open sign-up: `SIGNUP_OPEN=1` lets anyone create an account with an email
 * address and a password, in any environment, narrowed by
 * `SIGNUP_ALLOWED_DOMAINS` (a comma list) and `SIGNUP_INVITE_CODE`. Unset is the
 * closed deployment. The switch needs the account mail transport
 * ({@link invitationMailConfig}): an address is verified by mail before its
 * first sign-in, and without mail the switch stays inert, because an invite
 * code proves possession of the code, not of the address.
 */
export function openSignupConfig(
  source: Record<string, string | undefined> = process.env,
): OpenSignupConfig | null {
  if (!signupSwitchOn(source) || !invitationMailConfig(source)) return null;
  return {
    domains: (source.SIGNUP_ALLOWED_DOMAINS ?? "")
      .split(",")
      .map((domain) => domain.trim().toLowerCase().replace(/^@/, ""))
      .filter(Boolean),
    inviteCode: source.SIGNUP_INVITE_CODE?.trim() ?? "",
  };
}

export const SIGNUP_DISABLED_MESSAGE = "Account creation is disabled";

/** Equal secrets, in time that depends neither on where they differ nor on
 *  their lengths: both sides are hashed first. */
export function sameSecret(given: string, expected: string): boolean {
  return timingSafeEqual(createHash("sha256").update(given).digest(), createHash("sha256").update(expected).digest());
}

/** Why this address may not open an account by itself, or null when it may.
 *  The open rules narrow by domain and invite code, except for an address a
 *  pending invitation names: an invitation is an explicit admission, and the
 *  mailed confirmation still proves the mailbox. Without the switch the
 *  development rule stands. The answer never depends on whether an account
 *  exists, so it can be given before anything is looked up. */
export function signupRefusal(
  email: string,
  inviteCode: unknown,
  source: Record<string, string | undefined> = process.env,
  invited = false,
): string | null {
  const open = openSignupConfig(source);
  if (!open) return selfSignupEnabled(source) ? null : SIGNUP_DISABLED_MESSAGE;
  if (invited) return null;
  const domain = email.trim().toLowerCase().split("@")[1] ?? "";
  if (open.domains.length && !open.domains.includes(domain)) {
    return `Sign-up is limited to ${open.domains.map((name) => `@${name}`).join(", ")} addresses`;
  }
  if (open.inviteCode && !(typeof inviteCode === "string" && sameSecret(inviteCode.trim(), open.inviteCode))) {
    return "That invite code is not valid";
  }
  return null;
}

export interface InvitationMailConfig {
  readonly host: string;
  readonly port: number;
  readonly secure: boolean;
  readonly user?: string;
  readonly pass?: string;
  readonly from: string;
}

/**
 * Account mail (invitations, sign-up verification) reuses the connector's SMTP
 * settings (host, port, login, from) without its recipient allow-list, since
 * such mail goes to a new address by definition. The SMTP client speaks
 * implicit TLS, so the default port is 465. Null means no delivery: invitations
 * are shown as a link instead, and sign-up cannot open.
 */
export function invitationMailConfig(
  source: Record<string, string | undefined> = process.env,
): InvitationMailConfig | null {
  const host = source.CONNECTOR_EMAIL_HOST?.trim();
  const from = source.CONNECTOR_EMAIL_FROM?.trim();
  if (!host || !from) return null;
  const port = Number(source.CONNECTOR_EMAIL_PORT ?? 465);
  if (!Number.isInteger(port) || port <= 0) return null;
  return {
    host,
    port,
    secure: source.CONNECTOR_EMAIL_SECURE === "true" || port === 465,
    user: source.CONNECTOR_EMAIL_USER?.trim() || undefined,
    pass: source.CONNECTOR_EMAIL_PASS || undefined,
    from,
  };
}

export function invitationMailEnabled(): boolean {
  return invitationMailConfig() !== null;
}

/** Origins allowed to submit Better Auth requests. Browser aliases remain
 * explicit; the packaged desktop protocol is the only custom scheme. */
export function betterAuthTrustedOrigins(
  source: Record<string, string | undefined> = process.env,
): string[] {
  const candidates = [
    source.FRONTEND_ORIGIN ?? DEFAULT_FRONTEND_ORIGIN,
    source.BETTER_AUTH_URL ?? "http://localhost:3201",
    "useagent:/",
    ...(source.BETTER_AUTH_TRUSTED_ORIGINS ?? "").split(","),
  ];
  const origins = new Set<string>();
  for (const candidate of candidates) {
    const value = candidate.trim();
    if (!value) continue;
    if (value === "useagent:/") {
      origins.add(value);
      continue;
    }
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error("BETTER_AUTH_TRUSTED_ORIGINS accepts only HTTP(S) origins and the UseAgent desktop scheme");
    }
    origins.add(url.origin);
  }
  return [...origins];
}

/**
 * Which engines may actually run. SECURITY GATE: the
 * Claude/Codex ACP adapters are registered but still require an operator-provisioned
 * provider gateway and an explicit permission posture. They must never be activatable
 * through a direct `engine` on POST /api/runs - or any channel - unless an operator
 * explicitly opts in. The base set is the proven Chat/OpenCode/scripted path; the
 * `ENABLED_ENGINES` env (comma list) only ADDS engines on top
 * (e.g. `ENABLED_ENGINES=claude,codex`) and can never disable the base. Read per
 * call so a deploy flips it without a rebuild; unknown ids are ignored.
 */
const BASE_ENABLED_ENGINES: readonly EngineId[] = ["mock", "opencode", "daytona", "chat"];

export function enabledEnginesForEnv(
  env: Record<string, string | undefined>,
): Set<EngineId> {
  const set = new Set<EngineId>(BASE_ENABLED_ENGINES);
  const extra = env.ENABLED_ENGINES;
  if (extra) {
    for (const raw of extra.split(",")) {
      const id = raw.trim().toLowerCase();
      if ((ENGINE_IDS as readonly string[]).includes(id)) set.add(id as EngineId);
    }
  }
  return set;
}

export function enabledEngines(): Set<EngineId> {
  return enabledEnginesForEnv(process.env);
}

/** True iff `engine` is permitted to run in this deployment. Fail closed: an
 *  unknown or not-opted-in engine is not enabled. */
export function isEngineEnabled(engine: string): boolean {
  return enabledEngines().has(engine as EngineId);
}


/** Resolve the auth secret. Production (dev mode off) must supply its own. */
function resolveAuthSecret(): string {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (secret) return secret;
  if (!devModeEnabled()) {
    throw new Error(
      "BETTER_AUTH_SECRET is required when USEAGENT_DEV_MODE is off (production). " +
        "Set a strong secret and restart.",
    );
  }
  console.warn(
    "[env] BETTER_AUTH_SECRET is unset — using an insecure dev default. " +
      "Set it before deploying to production.",
  );
  return authSecretMaterial();
}

export const env = {
  DATABASE_URL:
    process.env.DATABASE_URL ?? "postgres://postgres@localhost:5432/useagent",
  PORT: Number(process.env.PORT ?? 3201),
  FRONTEND_ORIGIN: process.env.FRONTEND_ORIGIN ?? DEFAULT_FRONTEND_ORIGIN,
  BETTER_AUTH_URL: process.env.BETTER_AUTH_URL ?? "http://localhost:3201",
  // Lazy so the dedicated gateway process can reuse non-auth configuration
  // helpers without importing the backend's cookie-signing root. The full app's
  // auth module reads this getter at boot and keeps the same fail-closed policy.
  get BETTER_AUTH_SECRET(): string {
    return resolveAuthSecret();
  },
} as const;

/**
 * Team-memory (TencentDB-Agent-Memory) config for the optional shared memory
 * layer wired into the run context preamble (see src/memory/team-memory.ts).
 *
 * Read per call — like devModeEnabled() — so a deploy can toggle memory without
 * a rebuild and tests can flip it at runtime. `MEMORY_API_URL` unset → the whole
 * layer is a fast no-op, so the backend runs unchanged with zero memory setup.
 *
 * `MEMORY_API_URL` points at the memory-core gateway (default port 8420);
 * `MEMORY_API_KEY` is its `Authorization: Bearer` value. The service id + three
 * isolation ids carry dev defaults so a single-team local bring-up needs only
 * the URL (+ key); a multi-tenant deploy overrides them. See memory/README.md.
 */
export interface MemoryConfig {
  url: string;
  apiKey: string;
  serviceId: string;
  teamId: string;
  agentId: string;
  userId: string;
}

export function memoryConfig(): MemoryConfig | null {
  const url = process.env.MEMORY_API_URL?.trim();
  if (!url) return null;
  return {
    url: url.replace(/\/+$/, ""),
    apiKey: process.env.MEMORY_API_KEY ?? "",
    serviceId: process.env.MEMORY_SERVICE_ID ?? "useagent",
    teamId: process.env.MEMORY_TEAM_ID ?? "useagent",
    agentId: process.env.MEMORY_AGENT_ID ?? "useagent-backend",
    userId: process.env.MEMORY_USER_ID ?? "useagent",
  };
}

/**
 * Google social-sign-in config for better-auth (src/auth.ts). Gated exactly like
 * slackConfig(): read per call; BOTH `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`
 * must be set or the provider is off — `googleAuthConfig()` returns null and the
 * "Continue with Google" button is disabled. A
 * partial (one of the two set) is a misconfiguration: warn and stay off rather
 * than half-enable.
 *
 * The OAuth redirect URI Google must allow is `<BETTER_AUTH_URL>/api/auth/
 * callback/google`; set `BETTER_AUTH_URL` to the public app origin so the session
 * cookie lands first-party (the Next `/api/*` rewrite proxies it to the backend).
 */
export interface GoogleAuthConfig {
  clientId: string;
  clientSecret: string;
}

export function googleAuthConfig(): GoogleAuthConfig | null {
  const clientId = process.env.GOOGLE_CLIENT_ID?.trim();
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim();
  if (!clientId && !clientSecret) return null; // unset → silently off
  if (!clientId || !clientSecret) {
    console.warn(
      "[auth] GOOGLE_CLIENT_ID/GOOGLE_CLIENT_SECRET is only partially set — " +
        "Google sign-in disabled. Set both or neither.",
    );
    return null;
  }
  return { clientId, clientSecret };
}

/** True when the Google provider is fully configured (both keys present). */
export function googleAuthEnabled(): boolean {
  return googleAuthConfig() !== null;
}

/** The provider id better-auth registers for OpenID Connect sign-in. It names
 *  the callback path the identity provider must allow and the `providerId` of
 *  every account the provider vouches for, so it never changes. */
export const OIDC_PROVIDER_ID = "oidc";

const DEFAULT_OIDC_BUTTON_LABEL = "SSO";

/**
 * OpenID Connect sign-in for a self-hosted install (src/auth.ts), set up like
 * {@link googleAuthConfig}: read per call, and `OIDC_ISSUER`, `OIDC_CLIENT_ID`
 * and `OIDC_CLIENT_SECRET` must all be set or the provider is off. Anything in
 * between, or an issuer that is not an http(s) URL, is a misconfiguration:
 * warn and stay off rather than half-enable. `OIDC_BUTTON_LABEL` names the
 * provider on the sign-in button ("Sign in with <label>").
 *
 * The endpoints come from the issuer's discovery document
 * (`<OIDC_ISSUER>/.well-known/openid-configuration`). The redirect URI the
 * provider must allow is `<BETTER_AUTH_URL>/api/auth/oauth2/callback/oidc`.
 */
export interface OidcAuthConfig {
  readonly discoveryUrl: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly label: string;
}

export function oidcAuthConfig(
  source: Record<string, string | undefined> = process.env,
): OidcAuthConfig | null {
  const issuer = source.OIDC_ISSUER?.trim();
  const clientId = source.OIDC_CLIENT_ID?.trim();
  const clientSecret = source.OIDC_CLIENT_SECRET?.trim();
  if (!issuer && !clientId && !clientSecret) return null; // unset → silently off
  if (!issuer || !clientId || !clientSecret) {
    console.warn(
      "[auth] OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_CLIENT_SECRET are only partially set: " +
        "OpenID Connect sign-in disabled. Set all three or none.",
    );
    return null;
  }
  const url = URL.canParse(issuer) ? new URL(issuer) : null;
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:") || url.search || url.hash) {
    console.warn("[auth] OIDC_ISSUER is not an http(s) URL without a query: OpenID Connect sign-in disabled.");
    return null;
  }
  return {
    // OpenID Connect Discovery 1.0, section 4: drop a trailing slash, then
    // append the well-known path, so an issuer with a path keeps it.
    discoveryUrl: `${issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`,
    clientId,
    clientSecret,
    label: source.OIDC_BUTTON_LABEL?.trim() || DEFAULT_OIDC_BUTTON_LABEL,
  };
}

/** True when OpenID Connect sign-in is fully configured. */
export function oidcAuthEnabled(): boolean {
  return oidcAuthConfig() !== null;
}

/** True when a provider that vouches for an email address (Google or OpenID
 *  Connect) can sign people in: such a sign-in links an existing account with
 *  that verified address, so an account without a password still has a way in. */
export function providerSignInEnabled(): boolean {
  return googleAuthEnabled() || oidcAuthEnabled();
}

/**
 * GitHub config for real repository selection (src/github/*). Backend-only: the
 * token NEVER reaches React — it authenticates the repo listing here and rides
 * into a sandbox ONLY as a narrow, one-shot clone credential (see the adapter).
 *
 * Read per call (like memoryConfig/slackConfig) so a deploy can add a token
 * without a rebuild. `token` accepts the standard aliases GITHUB_TOKEN /
 * GH_TOKEN / GITHUB_PAT (a PAT or a pre-minted installation token). `owner` is
 * the org/user whose repos to list (GITHUB_ORG / GITHUB_OWNER); when unset and a
 * token is present we list the token user's own repos instead.
 *
 * "Configured" means we can list SOMETHING: a token (list the user's repos) or
 * an owner (list that org/user's PUBLIC repos unauthenticated, or private too
 * when a token is also set). Neither → the whole feature is a graceful no-op and
 * the API reports `configured:false`.
 *
 * NOTE (credential model): when no PAT is set, a configured GitHub *App*
 * (GITHUB_APP_*) is the fallback — {@link githubAppConfig} exposes its creds and
 * src/github/app-auth.ts mints short-lived installation tokens from them (the
 * narrowest practical credential; private-repo listing + clone ride that token).
 * Precedence is PAT > App > unconfigured; see {@link githubAuthSource}. The App
 * creds live in backend/.env, synced from the root .env by
 * scripts/sync-github-app-env.ts.
 */
export interface GithubConfig {
  token: string | null;
  owner: string | null;
}

export function githubConfig(): GithubConfig {
  const token =
    process.env.GITHUB_TOKEN?.trim() ||
    process.env.GH_TOKEN?.trim() ||
    process.env.GITHUB_PAT?.trim() ||
    null;
  const owner =
    process.env.GITHUB_ORG?.trim() || process.env.GITHUB_OWNER?.trim() || null;
  return { token, owner };
}

/**
 * GitHub App credentials (GITHUB_APP_ID + GITHUB_APP_PRIVATE_KEY). Read per call
 * like the other config resolvers; returns null unless BOTH the app id and a
 * PEM-looking private key are present, so a partial/garbage config disables the
 * App path with a warning rather than half-enabling it.
 *
 * `org` (GITHUB_ORG / GITHUB_OWNER) selects which installation to use when the
 * App is installed on more than one account. The private key is normalized so a
 * quoted single-line `.env` value with `\n` escapes and a real multi-line PEM
 * both work. src/github/app-auth.ts turns these into a short-lived installation
 * token; the token — never these creds — is what touches GitHub or a sandbox.
 */
export interface GithubAppConfig {
  appId: string;
  privateKey: string;
  org: string | null;
}

/** Decode an `.env`-stored PEM: strip wrapping quotes and turn `\n` into newlines. */
function normalizeGithubPem(raw: string): string {
  let s = raw.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1);
  }
  if (s.includes("\\n")) s = s.replace(/\\n/g, "\n");
  return s.trim();
}

export function githubAppConfig(): GithubAppConfig | null {
  const appId = process.env.GITHUB_APP_ID?.trim();
  const rawKey = process.env.GITHUB_APP_PRIVATE_KEY;
  if (!appId && !rawKey) return null; // unset → silently off
  if (!appId || !rawKey) {
    console.warn(
      "[github] GITHUB_APP_ID/GITHUB_APP_PRIVATE_KEY is only partially set — " +
        "GitHub App auth disabled. Set both or neither.",
    );
    return null;
  }
  const privateKey = normalizeGithubPem(rawKey);
  if (!privateKey.includes("-----BEGIN")) {
    console.warn(
      "[github] GITHUB_APP_PRIVATE_KEY is set but is not a PEM private key — " +
        "GitHub App auth disabled.",
    );
    return null;
  }
  const org =
    process.env.GITHUB_ORG?.trim() || process.env.GITHUB_OWNER?.trim() || null;
  return { appId, privateKey, org };
}

/** How repo listing + clone will authenticate. PAT wins; then a configured App;
 *  else anonymous (public repos of an owner, if one is set). */
export type GithubAuthSource = "pat" | "app" | "anon";

export function githubAuthSource(): GithubAuthSource {
  if (githubConfig().token) return "pat";
  if (githubAppConfig()) return "app";
  return "anon";
}

/** True when repo listing can return anything: a PAT, a GitHub App, or an owner
 *  (whose public repos we can list unauthenticated). */
export function githubConfigured(): boolean {
  const { token, owner } = githubConfig();
  return Boolean(token || owner || githubAppConfig());
}

/**
 * Product-organization id allowed to use the deployment-wide GitHub
 * connection. GitHub credentials are still process configuration rather than
 * per-org records, so they must be assigned to exactly one product tenant.
 *
 * `GITHUB_TENANT_ORG_ID` is the canonical binding. The two fallbacks preserve
 * the current single-tenant deployment while it migrates: the host bootstrap
 * already receives `USEAGENT_PRIMARY_ORG_ID`, and older installs carry their
 * tenant id in `SLACK_DEFAULT_ORG_ID`. Local development stays bound to the
 * seeded dev org only while the dev-org fallback is explicitly enabled.
 */
export function githubTenantOrgId(): string | null {
  return (
    process.env.GITHUB_TENANT_ORG_ID?.trim() ||
    primaryOrgId() ||
    (allowDevOrg() ? DEV_ORG_ID : null)
  );
}

/**
 * The organization an operator named as the deployment's own: it owns
 * deployment-wide work with no tenant of its own (free-model qualification
 * runs, the shared GitHub connection above). The host bootstrap sets
 * `USEAGENT_PRIMARY_ORG_ID`; older installs carry it in `SLACK_DEFAULT_ORG_ID`.
 * Null on a machine nobody configured, so a developer's backend never spends
 * sandbox time on deployment chores.
 */
export function primaryOrgId(): string | null {
  return (
    process.env.USEAGENT_PRIMARY_ORG_ID?.trim() ||
    process.env.SLACK_DEFAULT_ORG_ID?.trim() ||
    null
  );
}

/**
 * Slack adapter config for the optional Events-API integration (src/slack/*).
 * Gated by `SLACK_SIGNING_SECRET`; workspace OAuth tokens are resolved from the
 * encrypted integration connection store. `SLACK_BOT_TOKEN` is accepted only
 * with `SLACK_LEGACY_TEAM_ID` as an explicit single-workspace fallback.
 *
 * `SLACK_DEFAULT_ENGINE` (default "opencode") picks the engine a Slack-started
 * run uses; `SLACK_DEFAULT_MODEL` (default "claude-opus-5") its model.
 * `SLACK_API_URL` (default Slack) is overridable for tests. The HTTP Events
 * path and Socket Mode through `SLACK_APP_TOKEN` share the durable inbox.
 * `SLACK_CHANNEL_ALLOWLIST` (comma-separated channel ids) restricts inbound
 * events, including DMs, and server-initiated messages (automation
 * notifications/delivery); unset/empty = no restriction.
 */
export interface SlackConfig {
  signingSecret: string;
  apiUrl: string;
  defaultEngine: EngineId;
  model: string;
  /** Single-workspace compatibility only. OAuth connections resolve their own token. */
  legacyBotToken: string | null;
  legacyTeamId: string | null;
  /** Channel ids the adapter may ingest from (empty = all channels). Set via
   *  SLACK_CHANNEL_ALLOWLIST (comma-separated) to scope a fresh workspace
   *  connection to designated test channels. */
  channelAllowlist: ReadonlySet<string>;
}

const SLACK_ENGINES: readonly EngineId[] = ENGINE_IDS;

export function slackConfig(): SlackConfig | null {
  const signingSecret = process.env.SLACK_SIGNING_SECRET?.trim();
  if (!signingSecret) return null;
  const legacyBotToken = process.env.SLACK_BOT_TOKEN?.trim() || null;
  const legacyTeamId = process.env.SLACK_LEGACY_TEAM_ID?.trim() || null;
  if ((legacyBotToken && !legacyTeamId) || (!legacyBotToken && legacyTeamId)) {
    console.warn(
      "[slack] legacy fallback requires both SLACK_BOT_TOKEN and SLACK_LEGACY_TEAM_ID",
    );
  }

  const rawEngine = process.env.SLACK_DEFAULT_ENGINE?.trim();
  const defaultEngine =
    rawEngine && SLACK_ENGINES.includes(rawEngine as EngineId)
      ? (rawEngine as EngineId)
      : "opencode";

  const rawUrl = (process.env.SLACK_API_URL ?? "https://slack.com/api/").replace(/\/+$/, "");
  const apiUrl = rawUrl.endsWith("/api") ? `${rawUrl}/` : `${rawUrl}/api/`;

  const channelAllowlist = new Set(
    (process.env.SLACK_CHANNEL_ALLOWLIST ?? "")
      .split(",")
      .map((channel) => channel.trim())
      .filter(Boolean),
  );

  return {
    signingSecret,
    apiUrl,
    defaultEngine,
    model: process.env.SLACK_DEFAULT_MODEL?.trim() || "claude-opus-5",
    legacyBotToken: legacyBotToken && legacyTeamId ? legacyBotToken : null,
    legacyTeamId: legacyBotToken && legacyTeamId ? legacyTeamId : null,
    channelAllowlist,
  };
}

/** True when the Slack adapter is fully configured (both secrets present). */
export function slackEnabled(): boolean {
  return slackConfig() !== null;
}

export function legacySlackEnabled(): boolean {
  return Boolean(slackConfig()?.legacyBotToken);
}

/**
 * Where in-app run feedback is posted (runs/feedback-routes.ts): the channel
 * `FEEDBACK_SLACK_CHANNEL` in the workspace `FEEDBACK_SLACK_TEAM_ID` (default:
 * the legacy single workspace). Needs the Slack adapter. Null = feedback is
 * stored but no Slack notice is sent.
 */
export function feedbackSlackConfig(): { channel: string; teamId: string } | null {
  const channel = process.env.FEEDBACK_SLACK_CHANNEL?.trim();
  const slack = slackConfig();
  if (!channel || !slack) return null;
  const teamId = process.env.FEEDBACK_SLACK_TEAM_ID?.trim() || slack.legacyTeamId;
  return teamId ? { channel, teamId } : null;
}

/**
 * Email connector config (src/connectors/email/*). Gated like slackConfig():
 * read per call; the connector is a no-op unless `CONNECTOR_EMAIL_NOTIFY` is
 * `all` or `failed` (the trigger) AND a `from` + at least one allow-listed `to`
 * recipient are set. `all` mails every run completion, `failed` only failures.
 *
 * `CONNECTOR_EMAIL_DRYRUN=true` logs the fully-rendered payload instead of
 * sending (no SMTP host required). A real send needs `CONNECTOR_EMAIL_HOST`
 * (+ optional `PORT`/`SECURE`/`USER`/`PASS`); `to` is a comma-separated frozen
 * outbound allow-list. Any partial/inconsistent config disables the connector
 * with a warning rather than half-sending.
 */
export type ConnectorEmailNotify = "all" | "failed";

export interface ConnectorEmailConfig {
  host: string;
  port: number;
  secure: boolean;
  user?: string;
  pass?: string;
  from: string;
  to: string[];
  notify: ConnectorEmailNotify;
  dryRun: boolean;
}

export function connectorEmailConfig(): ConnectorEmailConfig | null {
  const notify = process.env.CONNECTOR_EMAIL_NOTIFY?.trim();
  if (notify !== "all" && notify !== "failed") return null; // unset/invalid → off

  const from = process.env.CONNECTOR_EMAIL_FROM?.trim() || "";
  const to = (process.env.CONNECTOR_EMAIL_TO ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!from || to.length === 0) {
    console.warn(
      "[connectors/email] CONNECTOR_EMAIL_NOTIFY is set but FROM/TO are incomplete — connector disabled.",
    );
    return null;
  }

  const dryRun = process.env.CONNECTOR_EMAIL_DRYRUN === "true";
  const host = process.env.CONNECTOR_EMAIL_HOST?.trim() || "";
  const port = Number(process.env.CONNECTOR_EMAIL_PORT ?? 587);
  const secure = process.env.CONNECTOR_EMAIL_SECURE === "true" || port === 465;

  if (!dryRun && !host) {
    console.warn(
      "[connectors/email] not in dry-run and CONNECTOR_EMAIL_HOST is unset — connector disabled. " +
        "Set CONNECTOR_EMAIL_DRYRUN=true to log payloads instead.",
    );
    return null;
  }

  return {
    host,
    port,
    secure,
    user: process.env.CONNECTOR_EMAIL_USER?.trim() || undefined,
    pass: process.env.CONNECTOR_EMAIL_PASS || undefined,
    from,
    to,
    notify,
    dryRun,
  };
}

/**
 * Fleet capacity + admission config (HA Stage A). Read per call so a deploy can
 * retune limits without a rebuild and tests can override at runtime. Defaults are
 * CONSERVATIVE for the current single host (12 vCPU / 62 GiB) running a 2 vCPU /
 * 8 GiB standard sandbox target with a warm pool of 1:
 *
 *   global cap = floor(host_cpu * (1 - margin) / sandbox_cpu)
 *              = floor(12000 * 0.85 / 2000) = 5   (cpu-bound; memory allows 6)
 *
 * so the box never oversubscribes its declared CPU. `orgMaxActiveSandboxes` (3)
 * leaves headroom for other tenants; `orgMaxQueueDepth` (40) is the durable
 * per-org queue ceiling that returns 429. Reservation math uses DECLARED sandbox cpu/memory, never
 * currently-resident RAM.
 */
export interface WorkloadTierConfig {
  readonly cpuMillicores: number;
  readonly memoryMib: number;
}

export interface FleetCapacityConfig {
  readonly globalMaxActiveSandboxes: number;
  readonly orgMaxActiveSandboxes: number;
  readonly orgMaxQueueDepth: number;
  readonly maxDispatchConcurrency: number;
  readonly safetyMarginPct: number;
  readonly hostCpuMillicores: number;
  readonly hostMemoryMib: number;
  readonly leaseTtlMs: number;
  readonly tiers: Readonly<Record<"standard" | "desktop", WorkloadTierConfig>>;
}

function fleetInt(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

export function fleetCapacityConfig(): FleetCapacityConfig {
  return {
    globalMaxActiveSandboxes: fleetInt("FLEET_GLOBAL_MAX_ACTIVE_SANDBOXES", 5),
    orgMaxActiveSandboxes: fleetInt("FLEET_ORG_MAX_ACTIVE_SANDBOXES", 3),
    orgMaxQueueDepth: fleetInt("FLEET_ORG_MAX_QUEUE_DEPTH", 40),
    maxDispatchConcurrency: Math.max(1, fleetInt("FLEET_MAX_DISPATCH_CONCURRENCY", 4)),
    safetyMarginPct: Math.min(fleetInt("FLEET_SAFETY_MARGIN_PCT", 15), 90),
    hostCpuMillicores: fleetInt("FLEET_HOST_CPU_MILLICORES", 12_000),
    hostMemoryMib: fleetInt("FLEET_HOST_MEMORY_MIB", 63_488),
    leaseTtlMs: fleetInt("FLEET_LEASE_TTL_MS", 1_200_000),
    tiers: {
      standard: {
        cpuMillicores: fleetInt("FLEET_SANDBOX_CPU_MILLICORES", 2_000),
        memoryMib: fleetInt("FLEET_SANDBOX_MEMORY_MIB", 8_192),
      },
      desktop: {
        cpuMillicores: fleetInt("FLEET_DESKTOP_CPU_MILLICORES", 4_000),
        memoryMib: fleetInt("FLEET_DESKTOP_MEMORY_MIB", 16_384),
      },
    },
  };
}
