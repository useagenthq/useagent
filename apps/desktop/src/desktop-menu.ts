import type { MenuItemConstructorOptions } from "electron";

export type TrayMenuState = {
  runner: string;
  image: string;
  visible: boolean;
};

export type DesktopMenuActions = {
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
  openLogsFolder: () => void,
): MenuItemConstructorOptions[] {
  return [
    ...(platform === "darwin" ? [{ role: "appMenu" as const }] : []),
    { role: "fileMenu" },
    { role: "editMenu" },
    { role: "viewMenu" },
    { role: "windowMenu" },
    {
      role: "help",
      submenu: [
        { label: "Open logs folder", click: openLogsFolder },
        ...(platform === "darwin" ? [] : [{ type: "separator" as const }, { role: "about" as const }]),
      ],
    },
  ];
}

export function trayMenuTemplate(state: TrayMenuState, actions: DesktopMenuActions): MenuItemConstructorOptions[] {
  return [
    { label: `Runner: ${state.runner}`, enabled: false },
    { label: "Sandboxes: Unknown", enabled: false },
    { label: `Image: ${state.image}`, enabled: false },
    { type: "separator" },
    { label: state.visible ? "Hide UseAgent" : "Open UseAgent", click: actions.toggleWindow },
    { label: "Open logs folder", click: actions.openLogsFolder },
    { label: "Quit", click: actions.quit },
  ];
}
