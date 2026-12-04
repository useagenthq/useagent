import { contextBridge, ipcRenderer } from "electron";
import { desktopChannels } from "./desktop-api";

contextBridge.exposeInMainWorld("useagentQuickAsk", {
  submit: (text: unknown) => ipcRenderer.send(desktopChannels.quickAskSubmit, text),
  close: () => ipcRenderer.send(desktopChannels.quickAskClose),
  onOpen: (callback: () => void) => {
    ipcRenderer.on(desktopChannels.quickAskOpen, () => callback());
  },
});
