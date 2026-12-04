import type { ConnectableSummary } from "./dedupe-integrations";

export interface IntegrationListSummary extends ConnectableSummary {
  configured: boolean;
  degradationReason: string | null;
}

export type IntegrationListState = "connected" | "needs_attention" | "ready" | "unavailable";

export function integrationListState(summary: IntegrationListSummary): IntegrationListState {
  if (summary.managed && summary.status === "connected") return "connected";
  if (summary.managed) return "unavailable";
  if (!summary.configured) return "unavailable";
  if (summary.connection?.status === "connected") return "connected";
  if (
    summary.connection?.status === "reauth_required" ||
    summary.connection?.status === "unhealthy"
  ) {
    return "needs_attention";
  }
  return "ready";
}

const stateOrder: Record<IntegrationListState, number> = {
  connected: 0,
  needs_attention: 1,
  ready: 2,
  unavailable: 3,
};

export function sortIntegrationsByState<T extends IntegrationListSummary>(
  integrations: readonly T[],
): T[] {
  return integrations
    .map((integration, index) => ({ integration, index }))
    .sort(
      (left, right) =>
        stateOrder[integrationListState(left.integration)] -
          stateOrder[integrationListState(right.integration)] || left.index - right.index,
    )
    .map(({ integration }) => integration);
}

export interface SharedUnavailableReasonGroup<T extends IntegrationListSummary> {
  reason: string;
  integrations: T[];
}

export function sharedUnavailableReasonGroups<T extends IntegrationListSummary>(
  integrations: readonly T[],
): SharedUnavailableReasonGroup<T>[] {
  const rowsByReason = new Map<string, T[]>();
  for (const integration of integrations) {
    if (integrationListState(integration) !== "unavailable") continue;
    if (integration.connection !== null) continue;
    if (!integration.degradationReason) continue;
    const rows = rowsByReason.get(integration.degradationReason) ?? [];
    rows.push(integration);
    rowsByReason.set(integration.degradationReason, rows);
  }
  return [...rowsByReason.entries()]
    .filter(([, rows]) => rows.length >= 2)
    .map(([reason, integrations]) => ({ reason, integrations }));
}

export function unavailableReasonNotice(reason: string): string {
  return reason === "Connector is not configured on this server."
    ? "Apps marked Unavailable are not set up on this server yet."
    : reason;
}

export function integrationCountLabel(integrations: readonly IntegrationListSummary[]): string {
  const connected = integrations.filter(
    (integration) => integrationListState(integration) === "connected",
  ).length;
  return `${integrations.length} ${integrations.length === 1 ? "app" : "apps"}, ${connected} connected`;
}
