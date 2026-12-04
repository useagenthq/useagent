import type { MenuItemConstructorOptions } from "electron";
import { quickAskShortcutChoices, type QuickAskShortcut } from "./quick-ask";

export type TrayMenuState = {
  runner: string;
  image: string;
  visible: boolean;
};

export type DesktopMenuActions = {
  openQuickAsk(): void;
  setQuickAskShortcut(shortcut: QuickAskShortcut): void;
  openLogsFolder(): void;
  toggleWindow(): void;
  quit(): void;
};

export function aboutPanelOptions(
  applicationVersion: string,
  build: string,
  runtimeVersion: string,
  platform: NodeJS.Platform = process.platform,
) {
  const versionWithBuild = `${applicationVersion} (build ${build})`;
  if (platform === "linux") return { applicationVersion: versionWithBuild };
  return platform === "darwin"
    ? { applicationVersion, version: build, credits: `Runtime: Electron ${runtimeVersion}` }
    : { applicationVersion: versionWithBuild, credits: `Runtime: Electron ${runtimeVersion}` };
}

export function logsDirectoryError(
  directory: string,
  opened: boolean,
): { title: string; message: string } | undefined {
  return opened ? undefined : { title: "Could not open the logs folder", message: directory };
}

export async function openLogsDirectory(
  directory: string,
  openPath: (path: string) => Promise<string>,
): Promise<boolean> {
  try {
    return (await openPath(directory)) === "";
  } catch {
    return false;
  }
}

export function applicationMenuTemplate(
  platform: NodeJS.Platform,
  shortcut: QuickAskShortcut,
  actions: DesktopMenuActions,
  quickAskEnabled = true,
): MenuItemConstructorOptions[] {
  const shortcutItems: MenuItemConstructorOptions[] = quickAskShortcutChoices(platform).map((choice) => ({
    label: choice.label,
    type: "radio",
    checked: choice.value === shortcut,
    click: () => actions.setQuickAskShortcut(choice.value),
  }));
  return [
    ...(platform === "darwin" ? [{ role: "appMenu" as const }] : []),
    {
      role: "fileMenu",
      submenu: [
        { label: "Quick ask", enabled: quickAskEnabled, click: actions.openQuickAsk },
        { label: "Quick ask shortcut", enabled: quickAskEnabled, submenu: shortcutItems },
        { type: "separator" },
        { role: platform === "darwin" ? "close" : "quit" },
      ],
    },
    { role: "editMenu" },
    { role: "viewMenu" },
    { role: "windowMenu" },
    {
      role: "help",
      submenu: [
        { label: "Open logs folder", click: actions.openLogsFolder },
        ...(platform === "darwin" ? [] : [{ type: "separator" as const }, { role: "about" as const }]),
      ],
    },
  ];
}

export function trayMenuTemplate(
  state: TrayMenuState,
  actions: DesktopMenuActions,
  quickAskEnabled = true,
): MenuItemConstructorOptions[] {
  return [
    { label: `Runner: ${state.runner}`, enabled: false },
    { label: "Sandboxes: Unknown", enabled: false },
    { label: `Image: ${state.image}`, enabled: false },
    { type: "separator" },
    { label: "Quick ask", enabled: quickAskEnabled, click: actions.openQuickAsk },
    { label: state.visible ? "Hide UseAgent" : "Open UseAgent", click: actions.toggleWindow },
    { label: "Open logs folder", click: actions.openLogsFolder },
    { label: "Quit", click: actions.quit },
  ];
}
