import { contextBridge, ipcRenderer } from "electron";
import { desktopChannels } from "./desktop-api";

contextBridge.exposeInMainWorld("useagentQuickAsk", {
  submit: (text: unknown): Promise<boolean> => ipcRenderer.invoke(desktopChannels.quickAskSubmit, text),
  close: () => ipcRenderer.send(desktopChannels.quickAskClose),
  onOpen: (callback: () => void) => {
    ipcRenderer.on(desktopChannels.quickAskOpen, () => callback());
  },
  onTaken: (callback: (text: string) => void) => {
    ipcRenderer.on(desktopChannels.quickAskTaken, (_event, text: string) => callback(text));
  },
});
