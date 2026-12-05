import { describe, expect, test } from "bun:test";
import {
  aboutPanelOptions,
  applicationMenuTemplate,
  logsDirectoryError,
  openLogsDirectory,
  trayMenuTemplate,
} from "./desktop-menu";

async function beforeDeadline<T>(promise: Promise<T>): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_resolve, reject) => setTimeout(() => reject(new Error("test deadline exceeded")), 1_000)),
  ]);
}

describe("desktop menus", () => {
  test("keeps the standard macOS menus and opens the logs folder from Help", () => {
    const calls: string[] = [];
    const actions = {
      openQuickAsk: () => calls.push("quick"),
      setQuickAskShortcut: (shortcut: string) => calls.push(shortcut),
      openLogsFolder: () => calls.push("logs"),
      toggleWindow: () => calls.push("toggle"),
      quit: () => calls.push("quit"),
    };
    const menu = applicationMenuTemplate("darwin", "CommandOrControl+Shift+Space", actions);
    expect(menu.slice(0, 5).map((item) => item.role)).toEqual(["appMenu", "fileMenu", "editMenu", "viewMenu", "windowMenu"]);
    const file = menu[1]!.submenu as Array<{ label?: string; role?: string; submenu?: Array<{ label?: string; checked?: boolean; click?: () => void }>; click?: () => void }>;
    expect(file.map((item) => item.label ?? item.role)).toEqual(["Quick ask", "Quick ask shortcut", undefined, "close"]);
    expect(file[1]?.submenu?.map((item) => item.label)).toEqual([
      "Cmd+Shift+Space",
      "Option+Shift+Space",
      "Cmd+Option+Shift+Space",
      "Off",
    ]);
    expect(file[1]?.submenu?.map((item) => item.checked)).toEqual([true, false, false, false]);
    file[0]?.click?.();
    file[1]?.submenu?.[3]?.click?.();
    const help = menu[5]!;
    expect(help.role).toBe("help");
    expect(help.submenu).toHaveLength(1);
    const openLogs = (help.submenu as Array<{ label?: string; click?: () => void }>)[0]!;
    expect(openLogs.label).toBe("Open logs folder");
    openLogs.click?.();
    expect(calls).toEqual(["quick", "off", "logs"]);
  });

  test("keeps standard non-macOS menus and puts About in Help", () => {
    const actions = {
      openQuickAsk: () => undefined,
      setQuickAskShortcut: () => undefined,
      openLogsFolder: () => undefined,
      toggleWindow: () => undefined,
      quit: () => undefined,
    };
    const menu = applicationMenuTemplate("win32", "off", actions);
    expect(menu.slice(0, 4).map((item) => item.role)).toEqual(["fileMenu", "editMenu", "viewMenu", "windowMenu"]);
    const file = menu[0]!.submenu as Array<{ label?: string; role?: string; submenu?: Array<{ label?: string; checked?: boolean }> }>;
    expect(file[1]?.submenu?.map((item) => item.label)).toEqual([
      "Ctrl+Shift+Space",
      "Alt+Shift+Space",
      "Ctrl+Alt+Shift+Space",
      "Off",
    ]);
    expect(file[1]?.submenu?.map((item) => item.checked)).toEqual([false, false, false, true]);
    expect(file[3]?.role).toBe("quit");
    const submenu = menu[4]!.submenu as Array<{ label?: string; role?: string; type?: string }>;
    expect(submenu).toEqual([
      expect.objectContaining({ label: "Open logs folder" }),
      { type: "separator" },
      { role: "about" },
    ]);
  });

  test("shows the saved shortcut while quick ask is disabled during startup", () => {
    const actions = {
      openQuickAsk: () => undefined,
      setQuickAskShortcut: () => undefined,
      openLogsFolder: () => undefined,
      toggleWindow: () => undefined,
      quit: () => undefined,
    };
    const menu = applicationMenuTemplate("darwin", "Alt+Shift+Space", actions, false);
    const file = menu[1]!.submenu as Array<{
      label?: string;
      enabled?: boolean;
      submenu?: Array<{ checked?: boolean }>;
    }>;
    expect(file[0]).toEqual(expect.objectContaining({ label: "Quick ask", enabled: false }));
    expect(file[1]).toEqual(expect.objectContaining({ label: "Quick ask shortcut", enabled: false }));
    expect(file[1]?.submenu?.map((item) => item.checked)).toEqual([false, true, false, false]);
    const tray = trayMenuTemplate({ runner: "online", image: "image", visible: true }, actions, false);
    expect(tray[4]).toEqual(expect.objectContaining({ label: "Quick ask", enabled: false }));
  });

  test("tray actions work for visible and hidden windows", () => {
    const calls: string[] = [];
    const actions = {
      openQuickAsk: () => calls.push("quick"),
      setQuickAskShortcut: () => undefined,
      openLogsFolder: () => calls.push("logs"),
      toggleWindow: () => calls.push("toggle"),
      quit: () => calls.push("quit"),
    };
    const visible = trayMenuTemplate({ runner: "online", image: "image@sha256:digest", visible: true }, actions);
    expect(visible.map((item) => item.label).filter(Boolean)).toEqual([
      "Runner: online",
      "Sandboxes: Unknown",
      "Image: image@sha256:digest",
      "Quick ask",
      "Hide UseAgent",
      "Open logs folder",
      "Quit",
    ]);
    const hidden = trayMenuTemplate({ runner: "offline", image: "unknown", visible: false }, actions);
    expect(hidden[5]!.label).toBe("Open UseAgent");
    visible[4]!.click?.(undefined as never, undefined as never, undefined as never);
    visible[5]!.click?.(undefined as never, undefined as never, undefined as never);
    visible[6]!.click?.(undefined as never, undefined as never, undefined as never);
    visible[7]!.click?.(undefined as never, undefined as never, undefined as never);
    expect(calls).toEqual(["quick", "toggle", "logs", "quit"]);
  });

  test("About shows separate application and build versions on macOS", () => {
    expect(aboutPanelOptions("0.0.5", "cb60f2cf", "44.2.0", "darwin")).toEqual({
      applicationVersion: "0.0.5",
      version: "cb60f2cf",
      credits: "Runtime: Electron 44.2.0",
    });
  });

  test("About includes the build in the application version on Windows and Linux", () => {
    expect(aboutPanelOptions("0.0.5", "cb60f2cf", "44.2.0", "win32")).toEqual({
      applicationVersion: "0.0.5 (build cb60f2cf)",
      credits: "Runtime: Electron 44.2.0",
    });
    expect(aboutPanelOptions("0.0.5", "cb60f2cf", "44.2.0", "linux")).toEqual({
      applicationVersion: "0.0.5 (build cb60f2cf)",
    });
  });

  test("opening the logs directory handles shell errors", async () => {
    const paths: string[] = [];
    expect(await beforeDeadline(openLogsDirectory("/standard/logs", async (path) => { paths.push(path); return ""; }))).toBe(true);
    expect(await beforeDeadline(openLogsDirectory("/standard/logs", async () => "folder unavailable"))).toBe(false);
    expect(await beforeDeadline(openLogsDirectory("/standard/logs", async () => { throw new Error("shell failed"); }))).toBe(false);
    expect(paths).toEqual(["/standard/logs"]);
  });

  test("returns the path to show when the logs directory cannot be opened", () => {
    expect(logsDirectoryError("/standard/logs", true)).toBeUndefined();
    expect(logsDirectoryError("/standard/logs", false)).toEqual({
      title: "Could not open the logs folder",
      message: "/standard/logs",
    });
  });
});
