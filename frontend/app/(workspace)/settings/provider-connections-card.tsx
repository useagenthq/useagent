"use client";

import {
  RiCheckboxCircleLine,
  RiCloseCircleLine,
  RiLoader4Line,
  RiRefreshLine,
} from "@remixicon/react";
import { useCallback, useMemo } from "react";
import { invalidateCapabilityCatalog } from "@/hooks/use-capability-catalog";
import { Button } from "@/components/base/buttons/button";
import { BackendUnreachable } from "@/components/shared/backend-unreachable";
import { cx } from "@/utils/cx";
import { ProviderConnectionPanel } from "./provider-connection-panel";
import {
  isActiveConnection,
  providerConnectionViews,
} from "./provider-connections-data";
import { useProviderConnections } from "./use-provider-connections";

export function ProviderConnectionsCard() {
  const { connections, deploymentProviders, enabledSandboxEngines, error, load, loading, offeredProviders, refreshing } =
    useProviderConnections();
  const views = useMemo(() => providerConnectionViews(connections, offeredProviders), [connections, offeredProviders]);
  const connectedCount = views.filter(
    (view) => isActiveConnection(view.apiKey) || isActiveConnection(view.chatGptOAuth),
  ).length;
  // Providers the server keys serve on the org's behalf; shown honestly next to
  // the org's own connections so "0 connected" never reads as "nothing works".
  const deploymentCount = views.filter(
    (view) =>
      deploymentProviders?.[view.provider] === true &&
      !isActiveConnection(view.apiKey) &&
      !isActiveConnection(view.chatGptOAuth),
  ).length;

  // A provider connection changed (an API key saved or revoked, a ChatGPT login
  // completed or logged out): the capability catalog carries these per actor,
  // so the next reader must ask again.
  const onConnectionChanged = useCallback(async () => {
    invalidateCapabilityCatalog();
    await load();
  }, [load]);

  if (error && connections.length === 0) {
    return <BackendUnreachable onRetry={() => void load()} />;
  }

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-2 text-body-2-regular text-text-secondary">
          {connectedCount + deploymentCount > 0 ? (
            <RiCheckboxCircleLine aria-hidden className="size-4 text-status-lime-text" />
          ) : (
            <RiCloseCircleLine aria-hidden className="size-4 text-foreground-icon-tertiary" />
          )}
          <span>
            {connectedCount} of {views.length} providers connected
            {deploymentCount > 0 ? `, ${deploymentCount} provided by this deployment` : ""}
          </span>
        </div>
        <Button
          variant="secondary"
          size="xs"
          className="rounded-full"
          disabled={refreshing}
          onClick={() => void load()}
          leadingIcon={(props) => (
            <RiRefreshLine
              {...props}
              className={cx(props.className, refreshing && "animate-spin")}
            />
          )}
        >
          Refresh
        </Button>
      </div>

      {loading ? (
        <div className="flex items-center gap-2 py-6 text-body-2-regular text-text-secondary">
          <RiLoader4Line aria-hidden className="size-4 animate-spin" />
          Loading provider connections...
        </div>
      ) : (
        views.map((view) => (
          <ProviderConnectionPanel
            key={view.provider}
            provider={view.provider}
            connection={view.apiKey}
            oauthConnection={view.chatGptOAuth}
            codexSandboxExecutionEnabled={enabledSandboxEngines?.includes("codex") ?? null}
            deploymentProvided={deploymentProviders?.[view.provider] === true}
            onSaved={onConnectionChanged}
          />
        ))
      )}

      {error && connections.length > 0 ? (
        <p className="text-caption-1-regular text-status-yellow-text">
          Refresh failed. Showing the last provider-connection snapshot.
        </p>
      ) : null}
    </div>
  );
}
