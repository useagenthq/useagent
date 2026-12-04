import { ENGINE_IDS, type EngineId } from "../db/schema";
import { catalogAccount, modelOfferedTo, userEmail } from "../provider-gateway/provider-accounts";
import {
  allowedModelsForEngine,
  defaultModelForEngine,
  isModelAllowedForEngine,
  isPersistedModelAllowedForEngine,
  isReplyModelAllowedForEngine,
} from "./model-policy";
import { providerForEngine, type ProviderId } from "../provider-gateway/provider";
import { engineAuthMode, engineUsesProviderGateway } from "./engine-auth-mode";
import { chatLlmEnabled } from "../chat/stream";
import { enabledEnginesForEnv } from "../env";
import { providerGatewayProblem } from "../provider-gateway/config";

export const USER_FACING_ENGINES = ["chat", "opencode", "claude", "codex", "pi"] as const;
export type UserFacingEngineId = (typeof USER_FACING_ENGINES)[number];

const POSITIVE_HEALTH = new Set(["ready", "healthy", "ok", "pass", "passed", "verified"]);
const ENGINE_ID_SET: ReadonlySet<string> = new Set(ENGINE_IDS);
const USER_FACING_ENGINE_SET: ReadonlySet<string> = new Set(USER_FACING_ENGINES);

export type EngineReadinessReason =
  | "enabled"
  | "disabled"
  | "provider_unhealthy"
  | "gateway_unconfigured"
  | "not_proven";

export interface EngineReadiness {
  readonly engine: UserFacingEngineId;
  readonly ready: boolean;
  readonly reason: EngineReadinessReason;
  readonly provider?: ProviderId;
  readonly providerHealth?: string;
  readonly message?: string;
}

export type EngineResolution =
  | { readonly ok: true; readonly engine: EngineId }
  | {
      readonly ok: false;
      readonly status: 400 | 403;
      readonly error: string;
      readonly engine?: EngineId;
      readonly reason?: EngineReadinessReason;
      readonly provider?: ProviderId;
      readonly providerHealth?: string;
      readonly message?: string;
    };

type RejectedEngineResolution = Extract<EngineResolution, { readonly ok: false }>;

export function engineResolutionErrorBody(
  resolution: RejectedEngineResolution,
): {
  readonly error: string;
  readonly engine?: EngineId;
  readonly reason?: EngineReadinessReason;
  readonly provider?: ProviderId;
  readonly providerHealth?: string;
  readonly message?: string;
} {
  return {
    error: resolution.error,
    ...(resolution.engine === undefined ? {} : { engine: resolution.engine }),
    ...(resolution.reason === undefined ? {} : { reason: resolution.reason }),
    ...(resolution.provider === undefined ? {} : { provider: resolution.provider }),
    ...(resolution.providerHealth === undefined
      ? {}
      : { providerHealth: resolution.providerHealth }),
    ...(resolution.message === undefined ? {} : { message: resolution.message }),
  };
}

export const ENGINE_DISPLAY_NAMES: Record<UserFacingEngineId, string> = {
  chat: "Chat",
  opencode: "OpenCode",
  claude: "Claude Code",
  codex: "Codex",
  pi: "Pi",
};

function providerHealthClause(provider: string, health: string | undefined): string | null {
  if (health === "insufficient_credit") return `${provider} reports insufficient credits.`;
  if (health === "not_proven") return `The ${provider} connection has not been verified yet.`;
  return null;
}

function unavailableMessage(readiness: EngineReadiness): string {
  const label = ENGINE_DISPLAY_NAMES[readiness.engine];
  const provider = readiness.provider === "anthropic"
    ? "Anthropic"
    : readiness.provider === "openai"
      ? "OpenAI"
      : readiness.provider === "cerebras"
        ? "Cerebras"
        : readiness.provider === "opencode"
          ? "OpenCode Zen"
          : "OpenRouter";
  if (readiness.reason === "provider_unhealthy" && readiness.provider) {
    if (readiness.providerHealth === "insufficient_credit") {
      return `${label} is configured, but ${provider} reports insufficient credits. Add credits or update the provider key in Settings, then retry.`;
    }
    const healthClause = providerHealthClause(provider, readiness.providerHealth);
    return `${label} is configured, but ${provider} is unavailable.${healthClause ? ` ${healthClause}` : ""} Check provider credentials and billing in Settings, then retry.`;
  }
  if (readiness.reason === "disabled") {
    return `${label} is turned off on this server. Pick another engine, or ask whoever runs this server to turn it on.`;
  }
  if (readiness.engine === "chat") {
    return "Chat is not set up on this server. Pick another engine, or ask whoever runs this server to set it up.";
  }
  if (readiness.reason === "gateway_unconfigured") {
    return `${label} runs in a sandbox that reaches models through the provider gateway, which is not wired: set GATEWAY_PUBLIC_URL and PROVIDER_GATEWAY_SECRET on the backend and restart it${readiness.providerHealth ? ` (${readiness.providerHealth})` : ""}.`;
  }
  if (readiness.provider) {
    return `${label} is configured, but no ${provider} connection is verified. Connect an ${provider} key in Settings, then retry.`;
  }
  return `${label} is configured but not ready. Check its provider connection in Settings, then retry.`;
}

function devModeEnabledForEnv(env: Record<string, string | undefined>): boolean {
  const explicit = env.USEAGENT_DEV_MODE;
  if (explicit !== undefined) return explicit === "true";
  return (env.NODE_ENV ?? "development") !== "production";
}

function healthFlag(name: string, env: Record<string, string | undefined>): string | null {
  return env[name]?.trim().toLowerCase() || null;
}

function explicitEngineHealth(engine: string, env: Record<string, string | undefined>): string | null {
  return healthFlag(`ENGINE_READINESS_${engine.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`, env);
}

function providerHealth(provider: ProviderId, env: Record<string, string | undefined>): string | null {
  return healthFlag(`PROVIDER_HEALTH_${provider.toUpperCase()}`, env);
}

/** Whether a provider carries positive release evidence (PROVIDER_HEALTH_*). */
export function providerProven(
  provider: ProviderId,
  env: Record<string, string | undefined> = process.env,
): boolean {
  return providerHealthStatus(provider, env) === "ready";
}

function providerHealthStatus(
  provider: ProviderId,
  env: Record<string, string | undefined>,
): "ready" | "unhealthy" | "not_proven" {
  const health = providerHealth(provider, env);
  if (!health) return "not_proven";
  if (POSITIVE_HEALTH.has(health)) return "ready";
  return "unhealthy";
}

/** A model is dispatchable only when its concrete paid provider has current,
 * positive release evidence. Engine readiness covers the default model; this
 * companion gate covers explicit model switches and persisted legacy rows. */
export function modelProviderReadyForEngine(
  engine: EngineId,
  model: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (engine === "chat") return chatLlmEnabled(env);
  if (engineAuthMode(engine, env) === null) return false;
  if (!engineUsesProviderGateway(engine, env)) return true;
  const provider = providerForEngine(engine, model);
  return provider === null || providerHealthStatus(provider, env) === "ready";
}

/** The shared acceptance and worker predicate. Keeping the two checks together
 * prevents a non-HTTP caller from validating only the engine or only the
 * selected model's paid provider. */
export function engineModelReadyForDispatch(
  engine: EngineId,
  model: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  return engineReadyForDispatch(engine, env) &&
    isModelAllowedForEngine(engine, model, env) &&
    modelProviderReadyForEngine(engine, model, env);
}

export function modelProviderReadinessErrorBody(
  engine: EngineId,
  model: string,
  env: Record<string, string | undefined> = process.env,
): {
  readonly error: "model_provider_not_ready";
  readonly engine: EngineId;
  readonly model: string;
  readonly provider?: ProviderId;
  readonly providerHealth?: string;
  readonly message: string;
} {
  const provider = providerForEngine(engine, model);
  const health = provider ? providerHealth(provider, env) ?? "not_proven" : undefined;
  const providerLabel = provider === "anthropic"
    ? "Anthropic"
    : provider === "openai"
      ? "OpenAI"
      : provider === "openrouter"
        ? "OpenRouter"
        : provider === "cerebras"
          ? "Cerebras"
          : provider === "opencode"
            ? "OpenCode Zen"
        : "The selected model provider";
  const action = health === "insufficient_credit"
    ? "Add credits or update the provider key in Settings, then retry."
    : "Check provider credentials and billing in Settings, then retry.";
  const healthClause = providerHealthClause(providerLabel, health);
  return {
    error: "model_provider_not_ready",
    engine,
    model,
    ...(provider ? { provider } : {}),
    ...(health ? { providerHealth: health } : {}),
    message: `${providerLabel} cannot run ${model}.${healthClause ? ` ${healthClause}` : ""} ${action}`,
  };
}

/** Readiness for a run that already crossed the acceptance transaction. */
export function persistedEngineModelReadyForDispatch(
  engine: EngineId,
  model: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  return engineReadyForDispatch(engine, env) &&
    isPersistedModelAllowedForEngine(engine, model, env) &&
    modelProviderReadyForEngine(engine, model, env);
}

function providerForDefaultEngineModel(
  engine: UserFacingEngineId,
  env: Record<string, string | undefined>,
): ProviderId | null {
  return providerForEngine(engine, defaultModelForEngine(engine, env));
}

export function engineReadiness(
  engine: UserFacingEngineId,
  env: Record<string, string | undefined> = process.env,
): EngineReadiness {
  if (!enabledEnginesForEnv(env).has(engine)) {
    return { engine, ready: false, reason: "disabled" };
  }

  if (engine === "chat") {
    return chatLlmEnabled(env)
      ? { engine, ready: true, reason: "enabled" }
      : { engine, ready: false, reason: "not_proven" };
  }

  const engineHealth = explicitEngineHealth(engine, env);
  if (!engineHealth || !POSITIVE_HEALTH.has(engineHealth) || engineAuthMode(engine, env) === null) {
    const readiness: EngineReadiness = { engine, ready: false, reason: "not_proven" };
    return { ...readiness, message: unavailableMessage(readiness) };
  }

  // Every sandbox engine boots its model traffic through the provider gateway;
  // without the wiring the run would be accepted and fail inside the adapter.
  const gatewayProblem = providerGatewayProblem(env);
  if (gatewayProblem) {
    const readiness: EngineReadiness = {
      engine,
      ready: false,
      reason: "gateway_unconfigured",
      providerHealth: gatewayProblem,
    };
    return { ...readiness, message: unavailableMessage(readiness) };
  }

  const provider = engineUsesProviderGateway(engine, env)
    ? providerForDefaultEngineModel(engine, env)
    : null;
  if (provider) {
    const status = providerHealthStatus(provider, env);
    if (status !== "ready") {
      const readiness: EngineReadiness = {
        engine,
        ready: false,
        reason: status === "unhealthy" ? "provider_unhealthy" : "not_proven",
        provider,
        providerHealth: providerHealth(provider, env) ?? "not_proven",
      };
      return { ...readiness, message: unavailableMessage(readiness) };
    }
  }
  return { engine, ready: true, reason: "enabled" };
}

/** Discoverability and dispatchability are separate contracts. A configured
 * engine stays visible so a user can understand and repair its provider state;
 * engineReadyForDispatch remains the fail-closed execution gate. */
export function configuredUserFacingEngines(
  env: Record<string, string | undefined> = process.env,
): readonly UserFacingEngineId[] {
  const enabled = enabledEnginesForEnv(env);
  return USER_FACING_ENGINES.filter((engine) =>
    engine === "chat" ? chatLlmEnabled(env) : enabled.has(engine)
  );
}

export function configuredEngineReadiness(
  env: Record<string, string | undefined> = process.env,
): Partial<Record<UserFacingEngineId, EngineReadiness>> {
  return Object.fromEntries(
    configuredUserFacingEngines(env).map((engine) => [engine, engineReadiness(engine, env)]),
  );
}

export function readyUserFacingEngines(
  env: Record<string, string | undefined> = process.env,
): readonly UserFacingEngineId[] {
  return USER_FACING_ENGINES.filter((engine) => engineReadiness(engine, env).ready);
}

/** Defense-in-depth for persisted runs. HTTP acceptance prevents new unsafe
 * rows, while this check also protects the worker from legacy rows and direct
 * database writes. Production never dispatches the scripted mock or an
 * unproven user-facing engine. */
export function engineReadyForDispatch(
  engine: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (!engineEnabledForDispatch(engine, env)) return false;
  if (!USER_FACING_ENGINE_SET.has(engine)) return true;
  return engineReadiness(engine as UserFacingEngineId, env).ready;
}

/** The engine is known and switched on for this deployment; says nothing about its provider's health. */
export function engineEnabledForDispatch(
  engine: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (!ENGINE_ID_SET.has(engine)) return false;
  if (engine === "chat") return chatLlmEnabled(env);
  if (engine === "mock") return devModeEnabledForEnv(env);
  return enabledEnginesForEnv(env).has(engine as EngineId);
}

export function configuredDefaultRunEngine(
  env: Record<string, string | undefined> = process.env,
): UserFacingEngineId | null {
  const raw = env.DEFAULT_RUN_ENGINE?.trim();
  if (!raw) return null;
  if (!USER_FACING_ENGINE_SET.has(raw)) return null;
  const engine = raw as UserFacingEngineId;
  return engineReadiness(engine, env).ready ? engine : null;
}

export function resolveAcceptedEngine(
  rawEngine: unknown,
  env: Record<string, string | undefined> = process.env,
): EngineResolution {
  if (rawEngine !== undefined && rawEngine !== null && rawEngine !== "") {
    if (
      typeof rawEngine !== "string" ||
      !ENGINE_ID_SET.has(rawEngine)
    ) {
      return { ok: false, status: 400, error: `engine must be one of: ${USER_FACING_ENGINES.join(", ")}` };
    }
    const engine = rawEngine as EngineId;
    if (engine === "mock") {
      if (devModeEnabledForEnv(env)) return { ok: true, engine };
      return { ok: false, status: 403, error: "engine_not_enabled", engine };
    }
    if (!enabledEnginesForEnv(env).has(engine)) {
      return {
        ok: false,
        status: 403,
        error: "engine_not_enabled",
        engine,
        ...(USER_FACING_ENGINE_SET.has(engine)
          ? {
              message: unavailableMessage({
                engine: engine as UserFacingEngineId,
                ready: false,
                reason: "disabled",
              }),
            }
          : {}),
      };
    }
    if (USER_FACING_ENGINE_SET.has(engine)) {
      const readiness = engineReadiness(engine as UserFacingEngineId, env);
      if (!readiness.ready) {
        return {
          ok: false,
          status: 403,
          error: "engine_not_ready",
          engine,
          reason: readiness.reason,
          provider: readiness.provider,
          providerHealth: readiness.providerHealth,
          message: readiness.message ?? unavailableMessage(readiness),
        };
      }
    }
    return { ok: true, engine };
  }

  if (devModeEnabledForEnv(env)) return { ok: true, engine: "mock" };

  const defaultEngine = configuredDefaultRunEngine(env);
  if (defaultEngine) return { ok: true, engine: defaultEngine };
  return { ok: false, status: 400, error: "engine is required" };
}

/** `account` is the reader's email: a provider restricted by PROVIDER_ACCOUNTS
 *  leaves the catalog of every account it does not list (and of no account). */
export function engineModelsForReadyEngines(
  env: Record<string, string | undefined> = process.env,
  account: string | null = null,
): Partial<Record<UserFacingEngineId, readonly string[]>> {
  const engines = readyUserFacingEngines(env);
  const models: Partial<Record<UserFacingEngineId, readonly string[]>> = {};
  for (const engine of engines) {
    models[engine] = allowedModelsForEngine(engine, env)
      .filter((model) => modelProviderReadyForEngine(engine, model, env) && modelOfferedTo(engine, model, account, env));
  }
  return models;
}

export function modelNotAllowedBody(
  engine: EngineId,
  model: string,
  account: string | null,
  env: Record<string, string | undefined> = process.env,
  extraAcceptedModels: readonly string[] = [],
) {
  const models = [...new Set([
    ...allowedModelsForEngine(engine, env),
    ...extraAcceptedModels,
  ])].filter((candidate) => modelOfferedTo(engine, candidate, account, env));
  const modelCodePoints = Array.from(model);
  const shownModel = modelCodePoints.length > 64 ? `${modelCodePoints.slice(0, 64).join("")}...` : model;
  const engineLabel = (ENGINE_DISPLAY_NAMES as Partial<Record<EngineId, string>>)[engine] ?? engine;
  const message = models.length > 0
    ? `${shownModel} is not offered for ${engineLabel}. Pick one of the listed models.`
    : `${shownModel} is not offered for ${engineLabel}. No model is offered for ${engineLabel} right now.`;
  return { error: "model_not_allowed" as const, engine, model, message, models };
}

/** The caller's account for one admission check and its refusal list. A lookup
 *  that fails reads as nobody's account: restricted providers are refused and
 *  left out of the list, and the answer stays a 400 instead of a 500. */
async function refusalAccount(
  userId: string | null | undefined,
  env: Record<string, string | undefined>,
  emailOf: (userId: string) => Promise<string | null>,
): Promise<string | null> {
  try {
    return await catalogAccount(userId, env, emailOf);
  } catch {
    return null;
  }
}

export async function modelRefusalFor(
  engine: EngineId,
  model: string,
  userId: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
  emailOf: (userId: string) => Promise<string | null> = userEmail,
) {
  const allowed = isModelAllowedForEngine(engine, model, env);
  // An unrestricted provider needs no account, as in modelOfferedToUser.
  if (allowed && modelOfferedTo(engine, model, null, env)) return null;
  const account = await refusalAccount(userId, env, emailOf);
  if (allowed && modelOfferedTo(engine, model, account, env)) return null;
  return modelNotAllowedBody(engine, model, account, env);
}

export async function replyModelRefusalFor(
  engine: EngineId,
  model: string,
  parentModel: string | null,
  userId: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
  emailOf: (userId: string) => Promise<string | null> = userEmail,
) {
  const allowed = isReplyModelAllowedForEngine(engine, model, parentModel, env);
  if (allowed && modelOfferedTo(engine, model, null, env)) return null;
  const account = await refusalAccount(userId, env, emailOf);
  if (allowed && modelOfferedTo(engine, model, account, env)) return null;
  const extras = parentModel && isReplyModelAllowedForEngine(engine, parentModel, parentModel, env)
    ? [parentModel]
    : [];
  return modelNotAllowedBody(engine, model, account, env, extras);
}

export function engineModelsForConfiguredEngines(
  env: Record<string, string | undefined> = process.env,
  account: string | null = null,
): Partial<Record<UserFacingEngineId, readonly string[]>> {
  const models: Partial<Record<UserFacingEngineId, readonly string[]>> = {};
  for (const engine of configuredUserFacingEngines(env)) {
    models[engine] = allowedModelsForEngine(engine, env)
      .filter((model) => modelProviderReadyForEngine(engine, model, env) && modelOfferedTo(engine, model, account, env));
  }
  return models;
}
