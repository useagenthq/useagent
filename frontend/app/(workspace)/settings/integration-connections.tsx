"use client";

import { RiCheckLine, RiLoader4Line, RiRefreshLine, RiShieldCheckLine } from "@remixicon/react";
import { useId, useMemo } from "react";
import { integrationVisual } from "@/app/(library)/apps/integrations";
import { Chip } from "@/components/base/badges/chip";
import { Button } from "@/components/base/buttons/button";
import { dedupeIntegrations } from "@/components/integrations/dedupe-integrations";
import {
  integrationCountLabel,
  integrationListState,
  sharedUnavailableReasonGroups,
  sortIntegrationsByState,
  unavailableReasonNotice,
} from "@/components/integrations/integration-list";
import { BackendUnreachable } from "@/components/shared/backend-unreachable";
import { cx } from "@/utils/cx";
import {
  type IntegrationSummary,
  integrationAccountLabel,
  integrationAuthLabel,
  integrationPermissionLabels,
} from "./integration-connections-data";
import { type IntegrationActionError, useIntegrations } from "./use-integrations";

function Status({ integration }: { integration: IntegrationSummary }) {
  const state = integrationListState(integration);
  if (state === "connected" && integration.managed) {
    return (
      <Chip variant="caption" color="soft" className="gap-1">
        <RiShieldCheckLine className="size-3.5" aria-hidden />
        Managed
      </Chip>
    );
  }
  if (state === "unavailable") {
    return (
      <Chip variant="caption" color="soft">
        Unavailable
      </Chip>
    );
  }
  if (state === "connected") {
    return (
      <Chip variant="caption" color="lime" className="gap-1">
        <RiCheckLine className="size-3.5" aria-hidden />
        Connected
      </Chip>
    );
  }
  if (state === "needs_attention" && integration.connection?.status === "reauth_required") {
    return (
      <Chip variant="caption" color="yellow">
        Reconnect
      </Chip>
    );
  }
  if (state === "needs_attention") {
    return (
      <Chip variant="caption" color="rose">
        Needs attention
      </Chip>
    );
  }
  return (
    <Chip variant="caption" color="soft">
      Not connected
    </Chip>
  );
}

function actionErrorStillApplies(
  error: IntegrationActionError,
  integration: IntegrationSummary | undefined,
): boolean {
  if (!integration) return true;
  const connected = integration.connection?.status === "connected";
  return error.kind === "disconnect_failed" ? connected : !connected;
}

function IntegrationRow({
  integration,
  actionError,
  busy,
  reasonNoticeId,
  onConnect,
  onDisconnect,
}: {
  integration: IntegrationSummary;
  actionError: IntegrationActionError | null;
  busy: boolean;
  reasonNoticeId?: string;
  onConnect: (provider: string) => void;
  onDisconnect: (provider: string, connectionId: string) => void;
}) {
  const visual = integrationVisual(integration.provider);
  const Icon = visual.icon;
  const accountLabel = integrationAccountLabel(integration);
  const connected = integration.connection?.status === "connected";
  const connectionId = connected ? integration.connection.id : null;
  const authLabel = integrationAuthLabel(integration);
  const permissionLabels = integrationPermissionLabels(integration);

  return (
    <li className="flex items-center gap-3 py-3" aria-describedby={reasonNoticeId}>
      <span className="flex size-11 shrink-0 items-center justify-center rounded-xl border border-border-button-default bg-background-primary-default">
        <Icon className={cx("size-6", visual.iconClass)} aria-hidden />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-body-2-medium text-text-primary">{integration.displayName}</p>
          <Status integration={integration} />
        </div>
        <p className="text-body-2-regular text-text-secondary">
          {accountLabel ?? integration.description}
        </p>
        {integration.degradationReason && !reasonNoticeId ? (
          <p className="text-caption-1-regular text-status-yellow-text">
            {integration.degradationReason}
          </p>
        ) : null}
        {connected && (authLabel || permissionLabels.length > 0) ? (
          <p className="text-caption-1-regular text-text-tertiary">
            {[authLabel, ...permissionLabels].filter(Boolean).join(" · ")}
          </p>
        ) : null}
        {connected && integration.permissions.scopes.length > 0 ? (
          <p
            className="truncate text-caption-1-regular text-text-tertiary"
            title={integration.permissions.scopes.join(", ")}
          >
            {integration.permissions.scopes.slice(0, 3).join(", ")}
            {integration.permissions.scopes.length > 3
              ? ` +${integration.permissions.scopes.length - 3} more`
              : ""}
          </p>
        ) : null}
        {actionError ? (
          <p role="alert" className="text-caption-1-regular text-status-rose-text">
            {actionError.message}
          </p>
        ) : null}
      </div>
      {integration.connectAvailable && !connected ? (
        <Button
          size="xs"
          variant="secondary"
          className="rounded-full"
          disabled={busy}
          onClick={() => onConnect(integration.provider)}
        >
          {busy
            ? "Connecting..."
            : actionError?.kind === "timed_out" || actionError?.kind === "popup_blocked"
              ? "Try again"
              : "Connect"}
        </Button>
      ) : null}
      {integration.disconnectAvailable && connectionId ? (
        <Button
          size="xs"
          variant="ghost"
          className="rounded-full text-text-tertiary transition-colors hover:bg-status-rose-background hover:text-status-rose-text"
          disabled={busy}
          onClick={() => onDisconnect(integration.provider, connectionId)}
        >
          {busy ? "Disconnecting..." : "Disconnect"}
        </Button>
      ) : null}
    </li>
  );
}

export function IntegrationConnections({ query = "" }: { query?: string }) {
  const sharedReasonNoticeBaseId = useId();
  const {
    actionError,
    busyProvider,
    connect,
    disconnect,
    error,
    integrations,
    load,
    loading,
    refreshing,
  } = useIntegrations();
  // One row per provider: the backend can list the same provider connected AND
  // available at once (the duplicate GitHub row bug); connected wins.
  const deduped = useMemo(() => dedupeIntegrations(integrations), [integrations]);
  const filtered = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    if (!normalized) return deduped;
    return deduped.filter(
      (integration) =>
        integration.displayName.toLowerCase().includes(normalized) ||
        integration.description.toLowerCase().includes(normalized),
    );
  }, [deduped, query]);
  const sorted = useMemo(() => sortIntegrationsByState(filtered), [filtered]);
  const sharedReasonGroups = useMemo(() => sharedUnavailableReasonGroups(sorted), [sorted]);
  const sharedReasonNotices = useMemo(
    () =>
      sharedReasonGroups.map((group, index) => ({
        ...group,
        id: `${sharedReasonNoticeBaseId}-unavailable-${index}`,
      })),
    [sharedReasonGroups, sharedReasonNoticeBaseId],
  );
  const reasonNoticeIdsByIntegration = useMemo(
    () =>
      new Map(
        sharedReasonNotices.flatMap(({ id, integrations: groupedIntegrations }) =>
          groupedIntegrations.map((integration) => [integration, id] as const),
        ),
      ),
    [sharedReasonNotices],
  );
  const actionErrorIntegration = actionError
    ? deduped.find(({ provider }) => provider === actionError.provider)
    : undefined;
  const visibleActionError =
    actionError && actionErrorStillApplies(actionError, actionErrorIntegration)
      ? actionError
      : null;

  if (error && integrations.length === 0) {
    return <BackendUnreachable onRetry={() => void load()} />;
  }

  if (loading) {
    return (
      <div className="flex items-center gap-2 py-6 text-body-2-regular text-text-secondary">
        <RiLoader4Line className="size-4 animate-spin" aria-hidden />
        Loading apps...
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-3">
        <p className="text-caption-1-regular text-text-secondary">
          {integrationCountLabel(sorted)}
        </p>
        <Button
          size="xs"
          variant="ghost"
          className="rounded-full"
          disabled={refreshing}
          leadingIcon={(props) => (
            <RiRefreshLine
              {...props}
              className={cx(props.className, refreshing && "animate-spin")}
            />
          )}
          onClick={() => void load()}
        >
          Refresh
        </Button>
      </div>
      {sharedReasonNotices.map(({ id, reason }) => (
        <p id={id} key={reason} className="text-caption-1-regular text-status-yellow-text">
          {unavailableReasonNotice(reason)}
        </p>
      ))}
      {sorted.length > 0 ? (
        <ul className="grid grid-cols-1 divide-y divide-separator-border sm:grid-cols-2 sm:gap-x-10 sm:divide-y-0">
          {sorted.map((integration) => (
            <IntegrationRow
              key={`${integration.provider}:${integration.connection?.id ?? "managed"}`}
              integration={integration}
              actionError={
                visibleActionError?.provider === integration.provider ? visibleActionError : null
              }
              busy={busyProvider === integration.provider}
              reasonNoticeId={reasonNoticeIdsByIntegration.get(integration)}
              onConnect={(provider) => void connect(provider)}
              onDisconnect={(provider, connectionId) => void disconnect(provider, connectionId)}
            />
          ))}
        </ul>
      ) : (
        <p className="py-5 text-body-2-regular text-text-secondary">
          No apps match your search.
        </p>
      )}
      {visibleActionError &&
      !sorted.some(({ provider }) => provider === visibleActionError.provider) ? (
        <p role="alert" className="text-caption-1-regular text-status-rose-text">
          {visibleActionError.message}
        </p>
      ) : null}
      {error && integrations.length > 0 ? (
        <p className="text-caption-1-regular text-status-yellow-text">
          Refresh failed. Showing the last integrations snapshot.
        </p>
      ) : null}
    </div>
  );
}
