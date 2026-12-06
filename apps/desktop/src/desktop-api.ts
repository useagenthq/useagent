import type { RunnerStatus } from "./runner";

export const desktopChannels = {
  connectRunner: "useagent-desktop:connect-runner",
  runnerStatus: "useagent-desktop:runner-status",
  openExternal: "useagent-desktop:open-external",
  takeQuickAsk: "useagent-desktop:take-quick-ask",
  confirmQuickAsk: "useagent-desktop:confirm-quick-ask",
  quickAskWaiting: "useagent-desktop:quick-ask-waiting",
  quickAskTaken: "useagent-desktop:quick-ask-taken",
  quickAskOpen: "useagent-desktop:quick-ask-open",
  quickAskSubmit: "useagent-desktop:quick-ask-submit",
  quickAskClose: "useagent-desktop:quick-ask-close",
  quickAskDraftStarted: "useagent-desktop:quick-ask-draft-started",
} as const;

export type DesktopApi = {
  version: string;
  platform: "darwin" | "win32" | "linux";
  connectRunner(token: string): Promise<void>;
  runnerStatus(): Promise<RunnerStatus>;
  openExternal(url: string): void;
  takeQuickAsk(): Promise<string | null>;
  /** New thread holds the quick ask: the app lets it go and the quick ask window clears. */
  confirmQuickAsk(text: string): void;
  /** Calls `listener` when a quick ask waits while New thread is open; the result stops listening. */
  onQuickAsk(listener: () => void): () => void;
};
