"use client";

import type { EngineId, RunFailureInfo } from "@useagent/agent-client/wire";
import { useCallback, useMemo, useState } from "react";
import {
  type EngineModelCatalog,
  type EngineReadinessCatalog,
  useEnabledEngineConfig,
} from "@/components/chat/engine-picker";
import { modelLabel, normalizeEngine } from "@/components/chat/types";
import { engineDisplayLabel } from "@/components/session-ui/provider-status-banner";
import type {
  FallbackEngineOption,
  ThreadErrorContinueEngine,
} from "@/components/session-ui/thread-error-banner";
import { continueRunOnEngine, runCreateFailureMessage } from "@/lib/create-run";

const CONTINUE_FAILED = "Couldn't continue on that engine. Try again.";

/** Build the ordered list of ready alternative engine + model choices a member
 *  can switch to right now when the current engine hit a usage limit. */
export function fallbackEngineOptions(
  failedEngine: EngineId,
  config: {
    readonly engines: readonly EngineId[];
    readonly models: EngineModelCatalog;
    readonly readiness: EngineReadinessCatalog;
    readonly localLoginOffered: readonly EngineId[];
    readonly loaded: boolean;
    readonly readinessKnown: boolean;
  },
): FallbackEngineOption[] {
  if (!config.loaded && !config.readinessKnown) return [];
  const limited = normalizeEngine(failedEngine);
  const options: FallbackEngineOption[] = [];
  for (const rawEngine of config.engines) {
    const engine = normalizeEngine(rawEngine);
    if (engine === limited) continue;
    const ready =
      config.readiness[engine]?.ready === true || config.localLoginOffered.includes(engine);
    if (!ready) continue;
    const models = config.models[engine] ?? [];
    for (const model of models) {
      options.push({
        engine,
        engineLabel: engineDisplayLabel(engine),
        model,
        modelLabel: modelLabel(model, engine),
      });
    }
  }
  return options;
}

/** One Continue click: its own idempotency key, returning null when accepted
 *  or the plain refusal message when rejected. */
export async function requestContinueOnEngine(
  runId: string,
  engine: EngineId,
  model: string,
  onAccepted?: (engine: EngineId, model: string) => void,
): Promise<string | null> {
  try {
    const response = await continueRunOnEngine(runId, { engine, model });
    if (!response.ok) return await runCreateFailureMessage(response, CONTINUE_FAILED);
    onAccepted?.(engine, model);
    return null;
  } catch {
    return CONTINUE_FAILED;
  }
}

export function shouldOfferResend(
  continueEngine: Pick<ThreadErrorContinueEngine, "options"> | undefined,
): boolean {
  return !continueEngine || continueEngine.options.length === 0;
}

/** Continue-on-another-engine controller for a failed latest run whose failure
 *  was classified as a usage or rate limit. Returns undefined for any other
 *  failure so the regular Resend banner stays unchanged. */
export function useContinueOnEngine(
  failedRun: {
    readonly id: string;
    readonly engine: EngineId;
    readonly failure?: RunFailureInfo | null;
  } | null,
  onContinued?: (engine: EngineId, model: string) => void,
): ThreadErrorContinueEngine | undefined {
  const engineConfig = useEnabledEngineConfig();
  const [state, setState] = useState<{
    runId: string;
    pending: boolean;
    pendingLabel: string | null;
    error: string | null;
  } | null>(null);

  const isUsageLimit = failedRun?.failure?.kind === "usage_limit";
  const runId = isUsageLimit ? failedRun.id : null;
  const current = state?.runId === runId ? state : null;
  const pending = current?.pending ?? false;

  const options = useMemo(
    () => (isUsageLimit && failedRun ? fallbackEngineOptions(failedRun.engine, engineConfig) : []),
    [isUsageLimit, failedRun, engineConfig],
  );

  const onContinue = useCallback(
    async (engine: EngineId, model: string) => {
      if (!runId || pending) return;
      const label = `${engineDisplayLabel(engine)} (${modelLabel(model, engine)})`;
      setState({ runId, pending: true, pendingLabel: label, error: null });
      const error = await requestContinueOnEngine(runId, engine, model, onContinued);
      if (error) {
        setState({ runId, pending: false, pendingLabel: null, error });
      }
    },
    [runId, pending, onContinued],
  );

  if (!isUsageLimit || !failedRun) return undefined;
  return {
    resetAt: failedRun.failure?.reset_at ?? null,
    options,
    onContinue,
    pending,
    pendingLabel: current?.pendingLabel ?? null,
    error: current?.error ?? null,
  };
}
