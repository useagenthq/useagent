"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  fetchThreadVerificationProofs,
  type ThreadVerificationProof,
} from "@/lib/verification-proofs";
import type { Turn } from "./conversation";

export function groupVerificationProofsByRun(
  proofs: readonly ThreadVerificationProof[] | undefined,
): ReadonlyMap<string, readonly ThreadVerificationProof[]> {
  const map = new Map<string, ThreadVerificationProof[]>();
  if (!proofs) return map;
  for (const item of proofs) {
    const existing = map.get(item.runId);
    if (existing) existing.push(item);
    else map.set(item.runId, [item]);
  }
  return map;
}

/** Loads durable verification proofs for a thread when not explicitly supplied. */
export function useThreadVerificationProofs(
  turns: readonly Turn[],
  override?: readonly ThreadVerificationProof[],
): ReadonlyMap<string, readonly ThreadVerificationProof[]> {
  const threadId = turns[0]?.run.thread_id ?? "";
  const signalKey = useMemo(
    () => turns.map((turn) => `${turn.run.id}:${turn.status}:${turn.steps.length}`).join("|"),
    [turns],
  );
  const [fetched, setFetched] = useState<readonly ThreadVerificationProof[]>([]);
  const generationRef = useRef(0);

  useEffect(() => {
    if (override !== undefined || !threadId) return;
    const generation = ++generationRef.current;
    const controller = new AbortController();
    void fetchThreadVerificationProofs(threadId, controller.signal)
      .then((items) => {
        if (generation === generationRef.current) setFetched(items);
      })
      .catch(() => {
        // Keep previous proofs if a background refresh fails.
      });
    return () => controller.abort();
  }, [threadId, signalKey, override]);

  const active = override ?? fetched;
  return useMemo(() => groupVerificationProofsByRun(active), [active]);
}
