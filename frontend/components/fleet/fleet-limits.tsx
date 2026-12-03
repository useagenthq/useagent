"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useOrgChanges } from "@/hooks/use-org-changes";
import { backendFetch } from "@/lib/backend-fetch";
import {
  extractCapacity,
  extractFleet,
  type CapacityData,
  type FleetData,
} from "./fleet-data";
import { LimitsRow } from "./limits-row";

const POLL_MS = 15_000;

async function readSnapshot<T>(
  request: Promise<Response>,
  extract: (data: unknown) => T | null,
): Promise<T | null> {
  try {
    const response = await request;
    if (!response.ok) return null;
    return extract(await response.json());
  } catch {
    return null;
  }
}

/**
 * Client wrapper for the Limits card (per-model token/cost burn + Daytona
 * footprint + fleet capacity / durable queue). The GET routes have no SSR seed,
 * so this fetches on mount, on every org run-change, and on a low-frequency
 * recovery poll. A transient failure keeps the last good snapshot.
 */
export function FleetLimits() {
  const [fleet, setFleet] = useState<FleetData | null>(null);
  const [capacity, setCapacity] = useState<CapacityData | null>(null);
  const [fleetFailed, setFleetFailed] = useState(false);
  const requestSequence = useRef(0);
  const lastAppliedRequest = useRef(0);

  const loadFleet = useCallback(async (signal?: AbortSignal) => {
    const request = ++requestSequence.current;
    const [nextFleet, nextCapacity] = await Promise.all([
      readSnapshot(backendFetch("/api/fleet", { signal, cache: "no-store" }), extractFleet),
      readSnapshot(
        backendFetch("/api/fleet/capacity", { signal, cache: "no-store" }),
        extractCapacity,
      ),
    ]);

    // Responses may land while newer reads are still pending. Apply each newer
    // result once, but never let an older response replace one already applied.
    if (request <= lastAppliedRequest.current) return;
    lastAppliedRequest.current = request;

    if (nextFleet) {
      setFleet(nextFleet);
      setFleetFailed(false);
    } else {
      setFleetFailed(true);
    }

    if (nextCapacity) setCapacity(nextCapacity);
  }, []);

  useOrgChanges((change) => {
    if (change.type === "run") void loadFleet();
  });

  useEffect(() => {
    const ctrl = new AbortController();
    void loadFleet(ctrl.signal);
    const id = setInterval(() => void loadFleet(ctrl.signal), POLL_MS);
    return () => {
      ctrl.abort();
      clearInterval(id);
    };
  }, [loadFleet]);

  return (
    <LimitsRow
      fleet={fleet}
      capacity={capacity}
      loadFailed={fleetFailed}
      onRetry={() => void loadFleet()}
    />
  );
}
