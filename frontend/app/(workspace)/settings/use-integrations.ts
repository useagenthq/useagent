"use client";

import { useCallback, useEffect, useState } from "react";
import { useOrgChanges } from "@/hooks/use-org-changes";
import type { IntegrationSummary } from "./integration-connections-data";
import {
  completeIntegrationConnect,
  disconnectIntegration,
  fetchIntegrations,
  startIntegrationConnect,
} from "./integrations-api";

const POLL_INTERVAL_MS = 1_000;

export type IntegrationActionErrorKind =
  | "popup_blocked"
  | "timed_out"
  | "connect_failed"
  | "disconnect_failed";

export interface IntegrationActionError {
  readonly provider: string;
  readonly kind: IntegrationActionErrorKind;
  readonly message: string;
}

const INTEGRATION_ACTION_ERROR_MESSAGES: Record<IntegrationActionErrorKind, string> = {
  popup_blocked:
    "Your browser blocked the sign-in window. Allow pop-ups for this site, then try again.",
  timed_out: "The sign-in window wasn't finished in time.",
  connect_failed: "Couldn't complete the connection flow.",
  disconnect_failed: "Couldn't disconnect that integration.",
};

class PopupBlockedError extends Error {}
class ConnectTimedOutError extends Error {}

function createActionError(
  provider: string,
  kind: IntegrationActionErrorKind,
): IntegrationActionError {
  return { provider, kind, message: INTEGRATION_ACTION_ERROR_MESSAGES[kind] };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

export function useIntegrations() {
  const [integrations, setIntegrations] = useState<IntegrationSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState(false);
  const [actionError, setActionError] = useState<IntegrationActionError | null>(null);
  const [busyProvider, setBusyProvider] = useState<string | null>(null);

  const load = useCallback(async () => {
    setRefreshing(true);
    try {
      setIntegrations(await fetchIntegrations());
      setError(false);
    } catch {
      setError(true);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get("integration") === "connected" && window.opener) {
      window.opener.postMessage(
        {
          type: "useagent:integration-connected",
          provider: params.get("integration_provider"),
        },
        window.location.origin,
      );
      window.close();
      return;
    }
    const state = params.get("state")?.trim();
    if (!state) return;
    const callback = Object.fromEntries(
      [...params.entries()].filter(([key]) => key !== "state"),
    );
    let cancelled = false;
    void (async () => {
      const provider = params.has("installation_id") ? "github" : "integration";
      setBusyProvider(provider);
      setActionError(null);
      try {
        const connection = await completeIntegrationConnect(state, callback);
        if (!connection || cancelled) return;
        await load();
        window.history.replaceState({}, "", `${window.location.pathname}#integrations`);
        if (window.opener) window.close();
      } catch {
        if (!cancelled) setActionError(createActionError(provider, "connect_failed"));
      } finally {
        if (!cancelled) setBusyProvider(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [load]);

  useOrgChanges((change) => {
    if (change.type === "integration_connection") void load();
  });

  const connect = useCallback(
    async (provider: string) => {
      setBusyProvider(provider);
      setActionError(null);
      try {
        const started = await startIntegrationConnect(provider);
        const popup = window.open(
          started.redirectUrl,
          `useagent-connect-${provider}`,
          "popup,width=640,height=760",
        );
        if (!popup) throw new PopupBlockedError();
        const expiresAt = started.expiresAt ? Date.parse(started.expiresAt) : NaN;
        const deadline = Number.isFinite(expiresAt) ? expiresAt : Date.now() + 10 * 60_000;
        while (Date.now() < deadline) {
          await delay(POLL_INTERVAL_MS);
          if (popup.closed) {
            await load();
            return;
          }
          if (provider !== "github" && provider !== "slack" && await completeIntegrationConnect(started.state)) {
            popup.close();
            await load();
            return;
          }
        }
        throw new ConnectTimedOutError();
      } catch (caught) {
        const kind =
          caught instanceof PopupBlockedError
            ? "popup_blocked"
            : caught instanceof ConnectTimedOutError
              ? "timed_out"
              : "connect_failed";
        setActionError(createActionError(provider, kind));
      } finally {
        setBusyProvider(null);
      }
    },
    [load],
  );

  const disconnect = useCallback(
    async (provider: string, connectionId: string) => {
      setBusyProvider(provider);
      setActionError(null);
      try {
        await disconnectIntegration(provider, connectionId);
        await load();
      } catch {
        setActionError(createActionError(provider, "disconnect_failed"));
      } finally {
        setBusyProvider(null);
      }
    },
    [load],
  );

  return {
    actionError,
    busyProvider,
    connect,
    disconnect,
    error,
    integrations,
    load,
    loading,
    refreshing,
  };
}
