/**
 * Provider connection UI model. Mirrors the public metadata-only backend API;
 * credential values are intentionally absent from every read shape.
 */
import {
  decodeProviderConnectionMeta,
  decodeProviderConnections,
  MODEL_PROVIDER_CONNECTION_PROVIDERS,
  PROVIDER_CONNECTION_AUTH_METHODS,
  PROVIDER_CONNECTION_PROVIDERS,
  PROVIDER_CONNECTION_STATUSES,
  type ProviderConnectionAuthMethod,
  type ProviderConnectionMeta,
  type ProviderConnectionMetadata,
  type ProviderConnectionProvider,
  type ProviderConnectionStatus,
} from "@useagent/agent-client/provider-connections";

export {
  MODEL_PROVIDER_CONNECTION_PROVIDERS,
  PROVIDER_CONNECTION_AUTH_METHODS,
  PROVIDER_CONNECTION_PROVIDERS,
  PROVIDER_CONNECTION_STATUSES,
  type ProviderConnectionAuthMethod,
  type ProviderConnectionMeta,
  type ProviderConnectionMetadata,
  type ProviderConnectionProvider,
  type ProviderConnectionStatus,
};

export type CodexChatGptLogin =
  | {
      type: "chatgpt";
      loginId: string;
      authUrl: string;
    }
  | {
      type: "chatgptDeviceCode";
      loginId: string;
      verificationUrl: string;
      userCode: string;
    };

export interface CodexChatGptStatus {
  account: {
    authMode: string | null;
    email: string | null;
    planType: string | null;
  } | null;
  requiresOpenaiAuth: boolean;
}

/** One rolling usage window of the ChatGPT subscription behind the Codex engine. */
export interface CodexRateLimitWindow {
  usedPercent: number;
  windowDurationMins: number | null;
  /** Unix seconds when the window resets. */
  resetsAt: number | null;
}

export interface CodexRateLimits {
  planType: string | null;
  primary: CodexRateLimitWindow | null;
  secondary: CodexRateLimitWindow | null;
}

function safeRateLimitWindow(value: unknown): CodexRateLimitWindow | null {
  if (!isRecord(value) || typeof value.usedPercent !== "number") return null;
  return {
    usedPercent: value.usedPercent,
    windowDurationMins:
      typeof value.windowDurationMins === "number" ? value.windowDurationMins : null,
    resetsAt: typeof value.resetsAt === "number" ? value.resetsAt : null,
  };
}

export function safeCodexRateLimits(value: unknown): CodexRateLimits | null {
  if (!isRecord(value)) return null;
  return {
    planType: typeof value.planType === "string" ? value.planType : null,
    primary: safeRateLimitWindow(value.primary),
    secondary: safeRateLimitWindow(value.secondary),
  };
}

export interface ProviderConnectionView {
  provider: ProviderConnectionProvider;
  apiKey: ProviderConnectionMeta | null;
  chatGptOAuth: ProviderConnectionMeta | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const safeProviderConnectionMeta = decodeProviderConnectionMeta;
export const safeProviderConnections = decodeProviderConnections;

export function safeCodexChatGptLogin(value: unknown): CodexChatGptLogin | null {
  if (!isRecord(value) || typeof value.loginId !== "string") return null;
  if (value.type === "chatgpt" && typeof value.authUrl === "string") {
    const authUrl = safeExternalAuthUrl(value.authUrl);
    return authUrl ? { type: value.type, loginId: value.loginId, authUrl } : null;
  }
  if (
    value.type === "chatgptDeviceCode" &&
    typeof value.verificationUrl === "string" &&
    typeof value.userCode === "string"
  ) {
    const verificationUrl = safeExternalAuthUrl(value.verificationUrl);
    if (!verificationUrl) return null;
    return {
      type: value.type,
      loginId: value.loginId,
      verificationUrl,
      userCode: value.userCode,
    };
  }
  return null;
}

export function safeCodexChatGptStatus(value: unknown): CodexChatGptStatus | null {
  if (!isRecord(value) || typeof value.requiresOpenaiAuth !== "boolean") return null;
  if (value.account === null) {
    return { account: null, requiresOpenaiAuth: value.requiresOpenaiAuth };
  }
  if (!isRecord(value.account)) return null;
  const { authMode, email, planType } = value.account;
  if (
    (authMode !== null && typeof authMode !== "string") ||
    (email !== null && typeof email !== "string") ||
    (planType !== null && typeof planType !== "string")
  ) {
    return null;
  }
  return {
    account: { authMode, email, planType },
    requiresOpenaiAuth: value.requiresOpenaiAuth,
  };
}

/** GET /api/config `providers`: which model providers the deployment serves
 *  from its own keys. Unknown or malformed input reads as "none". */
export function safeDeploymentProviders(
  value: unknown,
): Partial<Record<ProviderConnectionProvider, boolean>> {
  if (!isRecord(value)) return {};
  const out: Partial<Record<ProviderConnectionProvider, boolean>> = {};
  for (const provider of MODEL_PROVIDER_CONNECTION_PROVIDERS) {
    if (value[provider] === true) out[provider] = true;
  }
  return out;
}

export function safeEnabledSandboxEngines(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((engine): engine is string => typeof engine === "string"))];
}

export const PROVIDER_LABELS: Record<
  ProviderConnectionProvider,
  { name: string; scope: string; keyHint: string; keyPlaceholder: string }
> = {
  openai: {
    name: "OpenAI",
    scope: "Codex and OpenAI-compatible models",
    keyHint: "OpenAI API key",
    keyPlaceholder: "sk-...",
  },
  anthropic: {
    name: "Anthropic",
    scope: "Claude API and Anthropic-compatible models",
    keyHint: "Anthropic API key",
    keyPlaceholder: "sk-ant-...",
  },
  openrouter: {
    name: "OpenRouter",
    scope: "Models through OpenRouter",
    keyHint: "OpenRouter API key",
    keyPlaceholder: "sk-or-v1-...",
  },
  cerebras: {
    name: "Cerebras",
    scope: "Cerebras models in OpenCode",
    keyHint: "Cerebras API key",
    keyPlaceholder: "csk-...",
  },
  daytona: {
    name: "Daytona",
    scope: "Personal cloud sandbox runtime",
    keyHint: "Daytona API key",
    keyPlaceholder: "Daytona API key",
  },
  box: {
    name: "Box",
    scope: "Personal cloud computers (box.ascii.dev)",
    keyHint: "Box API key",
    keyPlaceholder: "Box API key",
  },
};

/** One row per provider this account is offered: every provider unless the
 *  server's manifest names the offered ones (a restricted provider has no row). */
export function offeredConnectionProviders(
  offered: readonly string[] | null | undefined,
): ProviderConnectionProvider[] {
  if (!offered) return [...MODEL_PROVIDER_CONNECTION_PROVIDERS];
  return MODEL_PROVIDER_CONNECTION_PROVIDERS.filter((provider) => offered.includes(provider));
}

export function providerConnectionViews(
  connections: ProviderConnectionMeta[],
  offered: readonly string[] | null = null,
): ProviderConnectionView[] {
  return offeredConnectionProviders(offered).map((provider) => {
    const providerConnections = connections.filter((item) => item.provider === provider);
    return {
      provider,
      apiKey: providerConnections.find((item) => item.authMethod === "api_key") ?? null,
      chatGptOAuth: providerConnections.find((item) => item.authMethod === "chatgpt_oauth") ?? null,
    };
  });
}

export function isActiveConnection(connection: ProviderConnectionMeta | null): boolean {
  return connection?.status === "connected";
}

export function providerStatusConnection(
  ...connections: (ProviderConnectionMeta | null)[]
): ProviderConnectionMeta | null {
  return (
    connections.find(isActiveConnection) ??
    connections.find((connection) => connection?.status === "reauth_required") ??
    connections.find((connection) => connection !== null) ??
    null
  );
}

export function accountLabel(connection: ProviderConnectionMeta | null): string | null {
  if (!connection) return null;
  return connection.metadata.email ?? connection.metadata.planType ?? "Account details saved";
}

/** Why a stored API key stopped working and what the person needs to do next. */
export function rejectedKeyNotice(
  connection: ProviderConnectionMeta | null,
  providerName: string,
): string | null {
  return connection?.authMethod === "api_key" && connection.status === "reauth_required"
    ? `${providerName} rejected this key because it expired or was revoked. Add a new key.`
    : null;
}

export function statusLabel(connection: ProviderConnectionMeta | null): string {
  if (!connection) return "No key added";
  if (connection.status === "connected") return "Connected";
  if (connection.status === "reauth_required") {
    return connection.authMethod === "api_key" ? "Add a new key" : "Sign in again";
  }
  return "Key removed";
}

/** Footer line under a computer provider form: whether a stored key changes
 *  where this user's threads run on this server. */
export function computerFooterCopy(
  name: string,
  userComputers: boolean | null,
  connected: boolean,
): string {
  if (userComputers === null) {
    return "Checking whether personal computers run your work on this server...";
  }
  if (!userComputers) {
    return "Stored for now. Runs stay on the server's computer until USER_COMPUTERS=on is set.";
  }
  return connected
    ? `Connected. ${name} runs your threads on your own account.`
    : `Once a key is stored, ${name} runs your threads on your own account instead of the server's computer.`;
}

/** Quiet, consistent tone for a status chip. "Connected" is the only positive
 *  state; a replacement-needed state keeps a subdued attention tone; every
 *  other state is neutral gray. The removed chip adds a small red
 *  dot at the call site so it stays distinguishable without shouting. */
export type ConnectionBadgeStatus = "completed" | "pending" | "disabled";

export function connectionBadgeStatus(
  connection: ProviderConnectionMeta | null,
): ConnectionBadgeStatus {
  if (isActiveConnection(connection)) return "completed";
  if (connection?.status === "reauth_required") return "pending";
  return "disabled";
}

export function safeProviderMetadata(input: {
  email: string;
  planType: string;
}): ProviderConnectionMetadata {
  const metadata: { email?: string; planType?: string } = {};
  const email = input.email.trim();
  const planType = input.planType.trim();
  if (email) metadata.email = email;
  if (planType) metadata.planType = planType;
  return metadata;
}

export function safeDaytonaMetadata(input: {
  snapshotName: string;
}): { snapshotName: string } | null {
  const snapshotName = input.snapshotName.trim();
  if (
    snapshotName.length < 1 ||
    snapshotName.length > 200 ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(snapshotName)
  ) {
    return null;
  }
  return { snapshotName };
}

/** Daytona needs a snapshot; Box may start from its base image. */
export function safeComputerMetadata(
  provider: "daytona" | "box",
  input: { snapshotName: string },
): { snapshotName?: string } | null {
  if (provider === "daytona") return safeDaytonaMetadata(input);
  const snapshotName = input.snapshotName.trim();
  if (!snapshotName) return {};
  return safeDaytonaMetadata({ snapshotName });
}

export function safeExternalAuthUrl(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

export function codexLoginUrl(login: CodexChatGptLogin | null): string | null {
  if (!login) return null;
  return safeExternalAuthUrl(login.type === "chatgpt" ? login.authUrl : login.verificationUrl);
}

export function codexAccountLabel(
  status: CodexChatGptStatus | null,
  connection: ProviderConnectionMeta | null,
): string {
  return (
    status?.account?.email ??
    connection?.metadata.email ??
    status?.account?.planType ??
    connection?.metadata.planType ??
    "No ChatGPT account connected"
  );
}

export function codexAuthStatusLabel(
  status: CodexChatGptStatus | null,
  connection: ProviderConnectionMeta | null,
): string {
  if (connection?.status === "connected" || status?.account?.authMode === "chatgpt") {
    return "Connected";
  }
  // "Sign in again" is a state of a STORED connection; with nothing stored,
  // the server's "needs OpenAI auth" flag just means not connected yet.
  if (connection?.status === "reauth_required") return "Sign in again";
  if (connection?.status === "revoked") return "Account removed";
  return "No account added";
}

/** The quiet-tone mapping for the ChatGPT connection chip, mirroring
 *  codexAuthStatusLabel so label and tone never diverge. */
export function codexAuthBadgeStatus(
  status: CodexChatGptStatus | null,
  connection: ProviderConnectionMeta | null,
): ConnectionBadgeStatus {
  if (isActiveConnection(connection) || status?.account?.authMode === "chatgpt") return "completed";
  if (connection?.status === "reauth_required") return "pending";
  return "disabled";
}
