import { contextBridge, ipcRenderer } from "electron";
import { desktopChannels } from "./desktop-api";
import type { QuickAskSubmitResult } from "./quick-ask";

contextBridge.exposeInMainWorld("useagentQuickAsk", {
  submit: (text: unknown): Promise<QuickAskSubmitResult> => ipcRenderer.invoke(desktopChannels.quickAskSubmit, text),
  close: () => ipcRenderer.send(desktopChannels.quickAskClose),
  draftStarted: () => ipcRenderer.send(desktopChannels.quickAskDraftStarted),
  onOpen: (callback: () => void) => {
    ipcRenderer.on(desktopChannels.quickAskOpen, () => callback());
  },
  onTaken: (callback: (text: string) => void) => {
    ipcRenderer.on(desktopChannels.quickAskTaken, (_event, text: string) => callback(text));
  },
});
