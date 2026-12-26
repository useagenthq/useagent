import type { IntegrationActionCatalogEntry } from "@useagent/agent-client/integrations";
import {
  executeIntegrationAction,
  listExecutableIntegrationActions,
  type ExecutableIntegrationAction,
} from "../../integrations/service";
import type { GatewayToolDescriptor } from "./descriptor";
import { errorResult, textResult } from "./tool-results";
import type { ToolTokenClaims } from "./token";

const SEARCH_LIMIT = 20;
const MAX_QUERY_CHARS = 160;

interface IntegrationToolService {
  list(scope: { readonly orgId: string; readonly userId: string }): Promise<ExecutableIntegrationAction[]>;
  execute(input: {
    readonly orgId: string;
    readonly userId: string;
    readonly connectionId: string;
    readonly actionId: string;
    readonly input: unknown;
    readonly idempotencyKey?: string;
    readonly approvalGranted: boolean;
  }): Promise<unknown>;
}

const productionService: IntegrationToolService = {
  list: listExecutableIntegrationActions,
  execute: executeIntegrationAction,
};

let serviceOverride: IntegrationToolService | null = null;

/** Test-only seam. Production always resolves connections through the tenant-scoped service. */
export function setIntegrationToolServiceForTest(service: IntegrationToolService | null): void {
  serviceOverride = service;
}

function service(): IntegrationToolService {
  return serviceOverride ?? productionService;
}

export const INTEGRATION_TOOLS = [
  {
    name: "integration_actions_search",
    description:
      "Search actions from the user's connected workspace integrations (returns local catalog metadata, never credentials).",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Operation words (e.g. linear update issue, gmail send)." },
        provider: { type: "string", description: "Optional provider filter (e.g. linear, gmail)." },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "integration_action_execute",
    description:
      "Execute one action from integration_actions_search against its connected account.",
    inputSchema: {
      type: "object",
      properties: {
        connectionId: { type: "string", description: "Connection id from search." },
        actionId: { type: "string", description: "Action id from search." },
        input: {
          type: "object",
          description: "Arguments matching the action's inputSchema.",
          additionalProperties: true,
        },
        idempotencyKey: { type: "string", description: "Optional retry key (same exact input only)." },
      },
      required: ["connectionId", "actionId", "input"],
      additionalProperties: false,
    },
  },
] as const satisfies readonly GatewayToolDescriptor[];

export const INTEGRATION_APPROVAL_REQUIRED_TOOL_NAMES: ReadonlySet<string> = new Set([
  "integration_action_execute",
]);

function checkedString(value: unknown, name: string): string {
  const normalized = typeof value === "string" ? value.trim() : "";
  if (!normalized) throw new Error(`${name} is required`);
  return normalized;
}

function searchable(entry: ExecutableIntegrationAction): string {
  return [
    entry.entry.provider,
    entry.entry.actionId,
    entry.entry.publicName,
    entry.entry.description,
  ].join(" ").toLowerCase();
}

/** Query words that carry no meaning for an action lookup; an agent's query is a sentence, not a keyword list. */
const STOP_WORDS = new Set(["a", "an", "the", "of", "to", "for", "in", "on", "or", "and", "my", "me", "with", "from", "that", "this", "all", "any", "some", "most", "recent", "latest", "new", "please"]);

/** Actions ranked by how many query words they mention; a word matches by prefix so "emails" finds "email". */
export function rankActions(actions: readonly ExecutableIntegrationAction[], query: string): ExecutableIntegrationAction[] {
  const terms = [...new Set(query.toLowerCase().split(/[^a-z0-9_.-]+/u).filter((term) => term.length > 1 && !STOP_WORDS.has(term)))];
  if (terms.length === 0) return [...actions];
  return actions
    .map((action, index) => {
      const text = searchable(action);
      const words = text.split(/[^a-z0-9]+/u);
      const score = terms.filter((term) => text.includes(term) || words.some((word) => word.startsWith(term) || (term.startsWith(word) && word.length > 3))).length;
      return { action, score, index };
    })
    .filter((ranked) => ranked.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((ranked) => ranked.action);
}

function safeCatalogResult(action: ExecutableIntegrationAction) {
  const entry = action.entry;
  return {
    connectionId: action.connectionId,
    provider: entry.provider,
    actionId: entry.actionId,
    publicName: entry.publicName,
    description: entry.description,
    inputSchema: entry.inputSchema,
    effect: entry.effect,
    approval: entry.approval,
    idempotent: entry.idempotent,
  };
}

function encodedResultSize(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value), "utf8");
  } catch {
    throw new Error("integration action returned a non-JSON result");
  }
}

function resultLimit(entry: IntegrationActionCatalogEntry, value: unknown): void {
  if (encodedResultSize(value) > entry.maxResultBytes) {
    throw new Error(`integration action result exceeded ${entry.maxResultBytes} bytes`);
  }
}

export async function executeIntegrationTool(
  claims: ToolTokenClaims,
  name: string,
  args: Record<string, unknown>,
) {
  try {
    if (name === "integration_actions_search") {
      const query = checkedString(args.query, "query");
      if (query.length > MAX_QUERY_CHARS) throw new Error(`query must be at most ${MAX_QUERY_CHARS} characters`);
      const provider = typeof args.provider === "string" ? args.provider.trim().toLowerCase() : "";
      const available = await service().list({ orgId: claims.orgId, userId: claims.userId });
      const scoped = available.filter((action) => !provider || action.entry.provider.toLowerCase() === provider);
      if (scoped.length === 0) {
        const connected = [...new Set(available.map((action) => action.entry.provider))].sort();
        return textResult(
          provider
            ? `No ${provider} integration is connected for this user.${connected.length ? ` Connected: ${connected.join(", ")}.` : ""}`
            : "No integrations are connected for this user.",
          { actions: [] },
        );
      }
      const ranked = rankActions(scoped, query);
      // Nothing scored: hand back what the provider offers so the agent can pick, rather than a dead end.
      const chosen = (ranked.length > 0 ? ranked : provider ? scoped : []).slice(0, SEARCH_LIMIT);
      const actions = chosen.map(safeCatalogResult);
      const summary =
        ranked.length > 0
          ? `Found ${actions.length} connected integration action${actions.length === 1 ? "" : "s"}.`
          : provider
            ? `No ${provider} action matched those words; listing ${actions.length} available ${provider} action${actions.length === 1 ? "" : "s"} instead.`
            : "No connected integration actions matched that search. Name the provider to list everything it offers.";
      return textResult(summary, { actions });
    }

    if (name === "integration_action_execute") {
      const connectionId = checkedString(args.connectionId, "connectionId");
      const actionId = checkedString(args.actionId, "actionId");
      const input = args.input;
      if (!input || typeof input !== "object" || Array.isArray(input)) {
        throw new Error("input must be an object");
      }
      const available = await service().list({ orgId: claims.orgId, userId: claims.userId });
      const selected = available.find(
        (action) => action.connectionId === connectionId && action.entry.actionId === actionId,
      );
      if (!selected) throw new Error("integration action is not available for this connected account");
      const idempotencyKey = typeof args.idempotencyKey === "string" && args.idempotencyKey.trim()
        ? args.idempotencyKey.trim()
        : undefined;
      const result = await service().execute({
        orgId: claims.orgId,
        userId: claims.userId,
        connectionId,
        actionId,
        input,
        approvalGranted: true,
        ...(idempotencyKey ? { idempotencyKey } : {}),
      });
      resultLimit(selected.entry, result);
      return textResult(`Completed ${actionId}.`, { connectionId, actionId, result });
    }

    return errorResult(`Unknown integration tool: ${name}`);
  } catch (error) {
    return errorResult(error instanceof Error ? error.message : "integration tool failed");
  }
}
