import type { RunnerStatus } from "./runner";

export const desktopChannels = {
  connectRunner: "useagent-desktop:connect-runner",
  runnerStatus: "useagent-desktop:runner-status",
  openExternal: "useagent-desktop:open-external",
  takeQuickAsk: "useagent-desktop:take-quick-ask",
  quickAskOpen: "useagent-desktop:quick-ask-open",
  quickAskSubmit: "useagent-desktop:quick-ask-submit",
  quickAskClose: "useagent-desktop:quick-ask-close",
} as const;

export type DesktopApi = {
  version: string;
  platform: "darwin" | "win32" | "linux";
  connectRunner(token: string): Promise<void>;
  runnerStatus(): Promise<RunnerStatus>;
  openExternal(url: string): void;
  takeQuickAsk(): Promise<string | null>;
};
