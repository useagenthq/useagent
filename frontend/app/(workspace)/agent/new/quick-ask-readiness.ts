import { FREE_LANE_ENGINE } from "./start-free-prompt";

export type QuickAskReadyState = {
  engineConfigLoaded: boolean;
  keysKnown: boolean;
  freeModelSettled: boolean;
  bridgeStateSet: boolean;
  runLocationSettled: boolean;
  catalogSelectionSettled: boolean;
};

export type QuickAskSelectionState = {
  freeModel: string | null;
  modelPicked: boolean;
  lockedBy: string | null;
  engine: string;
  model: string;
  resolvedEngine: string | null;
  selectableModelValues: readonly string[];
};

export function quickAskSelectionSettled(state: QuickAskSelectionState): {
  freeModelSettled: boolean;
  catalogSelectionSettled: boolean;
} {
  return {
    freeModelSettled: !state.freeModel
      || (state.modelPicked && !state.lockedBy)
      || (state.engine === FREE_LANE_ENGINE && state.model === state.freeModel),
    catalogSelectionSettled: state.resolvedEngine === state.engine
      && (state.selectableModelValues.length === 0 || state.selectableModelValues.includes(state.model)),
  };
}

export function quickAskReady(state: QuickAskReadyState): boolean {
  return state.engineConfigLoaded
    && state.keysKnown
    && state.freeModelSettled
    && state.bridgeStateSet
    && state.runLocationSettled
    && state.catalogSelectionSettled;
}

export async function takeQuickAskText(
  take: (() => Promise<string | null>) | undefined,
): Promise<string | null> {
  if (typeof take !== "function") return null;
  try {
    const value: unknown = await take();
    return typeof value === "string" && value.trim() ? value : null;
  } catch {
    return null;
  }
}
