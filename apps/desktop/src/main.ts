import {
  app,
  BrowserWindow,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  type MessageBoxOptions,
  nativeImage,
  safeStorage,
  screen,
  shell,
  Tray,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
} from "electron";
import { autoUpdater } from "electron-updater";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { desktopChannels } from "./desktop-api";
import { createRunnerController, stopRunnerBeforeQuit, type RunnerStatus } from "./runner";
import { desktopLoadErrorMessage, externalUrl, planeManifest, planeUrl, runnerToken, trustedIpcSender } from "./security";
import { createTokenStore } from "./token-store";
import { authScope } from "./auth-storage";
import { createDesktopWindow } from "./window";
import { createDesktopSignIn, desktopOrganizationLabel, type DesktopOrganization } from "./sign-in";
import { createDesktopAuthClient } from "./auth-client";
import {
  afterSingleInstanceLock,
  createLogFileWriter,
  createMainProcessFailureReporter,
  handleStartupFailure,
  mirrorConsoleToFile,
  registerMainProcessFailureMonitor,
  type MainProcessFailureReporter,
} from "./log-file";
import { BUILD_STAMP } from "./build-info";
import {
  aboutPanelOptions,
  applicationMenuTemplate,
  logsDirectoryError,
  openLogsDirectory,
  trayMenuTemplate,
} from "./desktop-menu";
import {
  changeQuickAskShortcut,
  createQuickAskInbox,
  quickAskRegistrationFailure,
  readQuickAskIdentity,
  readQuickAskShortcut,
  registerQuickAskShortcut,
  shouldDestroyQuickAskWindow,
  showsNewThread,
  trustedQuickAskSender,
  type QuickAskIdentity,
  type QuickAskShortcut,
  type QuickAskSubmitResult,
  validateQuickAskPrompt,
  withoutPageLoad,
  writeQuickAskShortcut,
} from "./quick-ask";
const keepRunningInBackground = process.env.USEAGENT_KEEP_RUNNING_IN_BACKGROUND === "1";
let mainWindow: BrowserWindow | undefined;
let tray: Tray | undefined;
let quitting = false;
let quitAfterRunnerStops = false;
let signIn: ReturnType<typeof createDesktopSignIn> | undefined;

function openLogsFolder(logsDirectory: string): void {
  void openLogsDirectory(logsDirectory, (path) => shell.openPath(path)).then((opened) => {
    const error = logsDirectoryError(logsDirectory, opened);
    if (error) dialog.showErrorBox(error.title, error.message);
  });
}

function completeSignIn(url: string): void {
  if (!signIn) { dialog.showErrorBox("Sign-in expired", "Open UseAgent and start sign-in again."); return; }
  void signIn.complete(url).catch((error: unknown) => {
    const reason = error instanceof Error ? error.message : String(error);
    console.error("desktop sign-in failed:", reason);
    dialog.showErrorBox("Sign-in did not complete", `${reason}\n\nReturn to UseAgent and try signing in again.`);
  });
}

app.on("open-url", (event, url) => { event.preventDefault(); completeSignIn(url); });

function runnerBinary(): string {
  if (process.platform !== "darwin" || !["arm64", "x64"].includes(process.arch)) {
    throw new Error("This desktop build does not include a runner for this platform.");
  }
  return join(process.resourcesPath, `useagent-runner-darwin-${process.arch}`);
}

function trusted(event: IpcMainInvokeEvent | IpcMainEvent, origin: string): void {
  const window = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
  if (!trustedIpcSender(event.senderFrame?.url ?? "", event.senderFrame === window?.webContents.mainFrame, origin)) {
    throw new Error("Unauthorized desktop request.");
  }
}

async function loadManifest(origin: string): Promise<{ image: string }> {
  try {
    const response = await fetch(`${origin}/api/config`, { signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error();
    return planeManifest(await response.json());
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("This desktop requires")) throw error;
    throw new Error(`Could not verify desktop compatibility with ${origin}.`);
  }
}

function configureUpdater(failures: MainProcessFailureReporter): void {
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.allowDowngrade = false;
  autoUpdater.on("error", failures.update);
  if (!app.isPackaged) return;
  const check = () => void autoUpdater.checkForUpdatesAndNotify().catch(failures.update);
  check();
  setInterval(check, 4 * 60 * 60_000).unref();
}

async function startDesktop(logsDirectory: string, failures: MainProcessFailureReporter): Promise<void> {
  app.setAboutPanelOptions(aboutPanelOptions(app.getVersion(), BUILD_STAMP, process.versions.electron, process.platform));
  const showLogs = (): void => openLogsFolder(logsDirectory);
  const settingsFile = join(app.getPath("userData"), "desktop-settings.json");
  let quickAskShortcut = await readQuickAskShortcut(settingsFile);
  Menu.setApplicationMenu(Menu.buildFromTemplate(applicationMenuTemplate(
    process.platform,
    quickAskShortcut,
    {
      openQuickAsk: () => undefined,
      setQuickAskShortcut: () => undefined,
      openLogsFolder: showLogs,
      toggleWindow: () => {
        const window = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
        if (window?.isVisible()) window.hide(); else window?.show();
      },
      quit: () => app.quit(),
    },
    false,
  )));
  const plane = planeUrl(process.env.USEAGENT_PLANE_URL);
  const manifest = await loadManifest(plane.origin);
  const runnerStore = createTokenStore(join(app.getPath("userData"), "runner-token"), plane.origin, safeStorage);
  let shellStatus: RunnerStatus | undefined;
  const runner = createRunnerController({
    binary: runnerBinary(),
    plane: plane.origin,
    shareLogins: [],
    onTokenRejected: () => void runnerStore.remove(),
  });
  // The quick ask shortcut setting is written in the background; Quit waits for it with the runner.
  let settingsWrite = Promise.resolve();
  app.on("before-quit", (event) => {
    quitting = true;
    if (quitAfterRunnerStops) return;
    event.preventDefault();
    void stopRunnerBeforeQuit(
      async () => { await Promise.all([runner.stop(), settingsWrite]); },
      () => {
        quitAfterRunnerStops = true;
        app.quit();
      },
    ).catch(() => { quitting = false; });
  });

  try {
    const token = await runnerStore.read();
    if (token) await runner.start(token);
  } catch {
    shellStatus = { state: "error", detail: "Secure runner token storage could not be read.", progress: 0 };
  }

  ipcMain.handle(desktopChannels.connectRunner, async (event, token: unknown) => {
    trusted(event, plane.origin);
    const validToken = runnerToken(token);
    await runnerStore.write(validToken);
    shellStatus = undefined;
    await runner.restart(validToken);
  });
  ipcMain.handle(desktopChannels.runnerStatus, async (event) => {
    trusted(event, plane.origin);
    return shellStatus ?? runner.getStatus();
  });
  // A waiting quick ask is saved next to this plane's sign-in state. The main window's own cookies say which
  // account and workspace it is in, as long as it loads no other page meanwhile; what the member sees is not
  // read while a page is still loading, since the screen may still show the last one.
  let mainPageLoads = 0;
  const mainWindowWorkspace = (whileLoading: boolean) => async (): Promise<QuickAskIdentity | null> => {
    const window = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
    if (!window) throw new Error("The UseAgent window is closed.");
    return withoutPageLoad(
      () => readQuickAskIdentity(plane, (url) => window.webContents.session.cookies.get({ url })),
      () => (!whileLoading && window.webContents.isLoadingMainFrame() ? null : mainPageLoads),
    );
  };
  const quickAskInbox = await createQuickAskInbox(
    join(app.getPath("userData"), `quick-ask.${authScope(plane.origin)}.json`),
    { shown: mainWindowWorkspace(false), signedIn: mainWindowWorkspace(true) },
  );
  ipcMain.on(desktopChannels.openExternal, (event, url: unknown) => {
    try {
      trusted(event, plane.origin);
      if (typeof url === "string" && url === new URL("/desktop-auth", plane).href) {
        void signIn?.begin().catch(() => dialog.showErrorBox("Browser unavailable", "Could not open the sign-in browser."));
        return;
      }
      void shell.openExternal(externalUrl(url)).catch(() => undefined);
    } catch {
      // Ignore requests outside the trusted top frame.
    }
  });

  const desktopWindow = createDesktopWindow(plane);
  mainWindow = desktopWindow;
  desktopWindow.webContents.on("did-start-navigation", (details) => {
    if (details.isMainFrame && !details.isSameDocument) mainPageLoads += 1;
  });
  const quickAskFile = join(app.getAppPath(), "quick-ask.html");
  const quickAskUrl = pathToFileURL(quickAskFile).href;
  let quickAskWindow: BrowserWindow | undefined;
  let quickAskAvailable = false;
  let destroyingQuickAsk = false;
  let refreshApplicationMenu = (): void => undefined;
  const destroyQuickAsk = (): void => {
    destroyingQuickAsk = true;
    quickAskAvailable = false;
    if (quickAskWindow && !quickAskWindow.isDestroyed()) quickAskWindow.destroy();
    if (!quitting) refreshApplicationMenu();
  };
  const quickAskStartupStopped = (): boolean =>
    destroyingQuickAsk || quitting || !mainWindow || mainWindow.isDestroyed();
  desktopWindow.on("close", (event) => {
    if (keepRunningInBackground && !quitting) {
      event.preventDefault();
      if (!desktopWindow.isDestroyed()) desktopWindow.hide();
    } else if (shouldDestroyQuickAskWindow(keepRunningInBackground, quitting)) {
      destroyQuickAsk();
    }
  });
  desktopWindow.on("closed", () => {
    if (mainWindow === desktopWindow) mainWindow = undefined;
  });

  const trustedQuickAsk = (event: IpcMainEvent | IpcMainInvokeEvent): boolean => {
    const currentQuickAskWindow = quickAskWindow;
    return Boolean(currentQuickAskWindow && trustedQuickAskSender({
      senderIsQuickAsk: !currentQuickAskWindow.isDestroyed() && event.sender === currentQuickAskWindow.webContents,
      frameIsMainFrame: !currentQuickAskWindow.isDestroyed()
        && event.senderFrame === currentQuickAskWindow.webContents.mainFrame,
      frameUrl: event.senderFrame?.url ?? "",
      expectedUrl: quickAskUrl,
    }));
  };
  ipcMain.on(desktopChannels.quickAskClose, (event) => {
    const currentQuickAskWindow = quickAskWindow;
    if (trustedQuickAsk(event) && currentQuickAskWindow && !currentQuickAskWindow.isDestroyed()) {
      currentQuickAskWindow.hide();
    }
  });
  // Answers whether the app accepted the text; the window keeps it until New thread takes it.
  ipcMain.handle(desktopChannels.quickAskSubmit, async (event, value: unknown): Promise<QuickAskSubmitResult> => {
    if (!trustedQuickAsk(event)) return "refused";
    const prompt = validateQuickAskPrompt(value);
    const currentQuickAskWindow = quickAskWindow;
    if (!mainWindow || mainWindow.isDestroyed()
      || !currentQuickAskWindow || currentQuickAskWindow.isDestroyed()) return "refused";
    if (!prompt) return typeof value === "string" && value.trim() ? "too-long" : "refused";
    // Kept for the account and workspace the main window shows, on disk before it is accepted. An earlier
    // quick ask the page has not taken yet is never overwritten; this one stays in the window.
    const kept = await quickAskInbox.put(prompt).catch((error: unknown) => {
      console.error("quick ask could not be kept:", error);
      return "failed" as const;
    });
    if (kept !== "accepted" || !mainWindow || mainWindow.isDestroyed() || currentQuickAskWindow.isDestroyed()) return kept;
    // The main window is never moved off a page, which may hold unsaved work (an artifact being edited):
    // off New thread the window stays up saying the quick ask waits for the next New thread.
    if (!showsNewThread(mainWindow.webContents.getURL(), new URL("/agent/new", plane))) return "accepted";
    currentQuickAskWindow.hide();
    mainWindow.show();
    mainWindow.focus();
    // New thread decides: an untouched one loads fresh and starts it, any other keeps what it holds.
    mainWindow.webContents.send(desktopChannels.quickAskWaiting);
    return "accepted";
  });
  // The app let the quick ask go (New thread took it, or the member deleted it): its window clears it.
  const clearQuickAskWindow = (text: string): void => {
    const currentQuickAskWindow = quickAskWindow;
    if (currentQuickAskWindow && !currentQuickAskWindow.isDestroyed()) {
      currentQuickAskWindow.webContents.send(desktopChannels.quickAskTaken, text);
    }
  };
  // New thread holds the quick ask now: the app lets it go.
  ipcMain.on(desktopChannels.confirmQuickAsk, (event, value: unknown) => {
    try {
      trusted(event, plane.origin);
    } catch {
      return;
    }
    if (typeof value === "string" && quickAskInbox.confirm(value)) clearQuickAskWindow(value);
  });
  // A quick ask typed in another account or workspace keeps waiting for it. The member hears so once for
  // each waiting quick ask, and may delete it rather than switch back.
  let toldAbout: (() => boolean) | undefined;
  const tellQuickAskWaitsElsewhere = async (text: string, drop: () => boolean): Promise<void> => {
    if (toldAbout === drop) return;
    toldAbout = drop;
    const options: MessageBoxOptions = {
      type: "info",
      title: "Quick ask not sent",
      message: "Your quick ask is waiting for another workspace",
      detail: "You typed it while another workspace or account was open, so it was not sent here. "
        + "Open New thread in that workspace to send it, or delete it.",
      buttons: ["Keep it", "Delete it"],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    };
    const window = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
    const { response } = window ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options);
    // Deletes only the quick ask this dialog was about, and only while it is still waiting.
    if (response === 1 && drop()) clearQuickAskWindow(text);
  };
  // New thread reads the waiting quick ask only in the account and workspace it was typed in.
  ipcMain.handle(desktopChannels.takeQuickAsk, async (event) => {
    trusted(event, plane.origin);
    return quickAskInbox.peek((text, drop) => {
      tellQuickAskWaitsElsewhere(text, drop).catch((error: unknown) => {
        // Not shown: the next New thread elsewhere tries again.
        if (toldAbout === drop) toldAbout = undefined;
        console.error("quick ask notice failed:", error);
      });
    }).catch((error: unknown) => {
      console.error("quick ask could not be handed over:", error);
      return null;
    });
  });
  // A draft typed into an empty quick ask belongs to the account and workspace shown when quick ask opened.
  ipcMain.on(desktopChannels.quickAskDraftStarted, (event) => {
    if (trustedQuickAsk(event)) quickAskInbox.draftStarted();
  });

  const activateQuickAsk = async (activatedQuickAskWindow: BrowserWindow): Promise<void> => {
    quickAskWindow = activatedQuickAskWindow;
    if (process.platform === "darwin") {
      activatedQuickAskWindow.setVisibleOnAllWorkspaces(
        true,
        { visibleOnFullScreen: true, skipTransformProcessType: true },
      );
    }
    activatedQuickAskWindow.webContents.on("will-attach-webview", event => event.preventDefault());
    activatedQuickAskWindow.webContents.on("will-navigate", event => event.preventDefault());
    activatedQuickAskWindow.webContents.on("will-redirect", event => event.preventDefault());
    activatedQuickAskWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    activatedQuickAskWindow.on("blur", () => {
      if (!activatedQuickAskWindow.isDestroyed()) activatedQuickAskWindow.hide();
    });
    activatedQuickAskWindow.on("close", (event) => {
      if (!quitting && !destroyingQuickAsk) {
        event.preventDefault();
        activatedQuickAskWindow.hide();
      }
    });
    try {
      await activatedQuickAskWindow.loadFile(quickAskFile);
      quickAskAvailable = true;
    } catch (error) {
      if (!destroyingQuickAsk) console.error("quick ask window failed to load:", error);
      destroyQuickAsk();
    }
  };

  const openQuickAsk = (): void => {
    const currentQuickAskWindow = quickAskWindow;
    if (!quickAskAvailable || !currentQuickAskWindow || !mainWindow || mainWindow.isDestroyed()
      || currentQuickAskWindow.isDestroyed()) return;
    const workArea = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    currentQuickAskWindow.setPosition(
      Math.round(workArea.x + (workArea.width - 640) / 2),
      Math.round(workArea.y + (workArea.height - 144) / 2),
    );
    if (process.platform === "darwin") app.focus({ steal: true });
    quickAskInbox.opened();
    currentQuickAskWindow.webContents.send(desktopChannels.quickAskOpen);
    currentQuickAskWindow.show();
    currentQuickAskWindow.focus();
  };
  let registeredShortcut: QuickAskShortcut | undefined;
  const applyQuickAskShortcut = (): void => {
    if (registeredShortcut && registeredShortcut !== "off") globalShortcut.unregister(registeredShortcut);
    registeredShortcut = undefined;
    const registered = registerQuickAskShortcut(quickAskShortcut, (accelerator) =>
      globalShortcut.register(accelerator, openQuickAsk));
    if (registered && quickAskShortcut !== "off") registeredShortcut = quickAskShortcut;
    if (!registered) {
      const failure = quickAskRegistrationFailure(quickAskShortcut, process.platform);
      console.error(`${failure.title}: ${failure.message}`);
      void dialog.showMessageBox({ type: "warning", title: failure.title, message: failure.message });
    }
  };
  const menuActions = {
    openQuickAsk,
    setQuickAskShortcut: (shortcut: QuickAskShortcut): void => {
      if (!quickAskAvailable) return;
      const previous = quickAskShortcut;
      const result = changeQuickAskShortcut(
        previous,
        shortcut,
        (accelerator) => globalShortcut.register(accelerator, openQuickAsk),
        (accelerator) => globalShortcut.unregister(accelerator),
      );
      quickAskShortcut = result.shortcut;
      if (result.accepted && result.shortcut === previous) return;
      if (result.accepted) {
        registeredShortcut = result.shortcut === "off" ? undefined : result.shortcut;
      }
      refreshApplicationMenu();
      if (result.accepted) {
        settingsWrite = settingsWrite.then(() => writeQuickAskShortcut(settingsFile, shortcut))
          .catch((error: unknown) => console.error("quick ask settings write failed:", error));
      } else {
        const failure = quickAskRegistrationFailure(shortcut, process.platform);
        console.error(`${failure.title}: ${failure.message}`);
        void dialog.showMessageBox({ type: "warning", title: failure.title, message: failure.message });
      }
    },
    openLogsFolder: showLogs,
    toggleWindow: () => {
      const window = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
      if (window?.isVisible()) window.hide(); else window?.show();
    },
    quit: () => app.quit(),
  };
  refreshApplicationMenu = () => {
    Menu.setApplicationMenu(Menu.buildFromTemplate(applicationMenuTemplate(
      process.platform,
      quickAskShortcut,
      menuActions,
      quickAskAvailable,
    )));
  };
  app.on("will-quit", () => {
    if (registeredShortcut && registeredShortcut !== "off") globalShortcut.unregister(registeredShortcut);
    destroyQuickAsk();
  });
  signIn = createDesktopSignIn(
    plane,
    desktopWindow,
    createDesktopAuthClient(plane, app.getPath("userData")),
    async (organizations: readonly DesktopOrganization[]) => {
      const options: MessageBoxOptions = {
        type: "question",
        title: "Choose workspace",
        message: "Choose the workspace to open in UseAgent.",
        buttons: [...organizations.map(desktopOrganizationLabel), "Cancel"],
        defaultId: 0,
        cancelId: organizations.length,
        noLink: true,
      };
      const result = !desktopWindow.isDestroyed() && desktopWindow.isVisible()
        ? await dialog.showMessageBox(desktopWindow, options)
        : await dialog.showMessageBox(options);
      return organizations[result.response]?.id;
    },
  );
  // A failed restore has already cleared Chromium's auth cookies; only a verified session opens the product.
  const restored = await signIn.restore();
  if (app.isPackaged) app.setAsDefaultProtocolClient("useagent");
  const trayImage = nativeImage.createFromPath(join(app.getAppPath(), "resources/trayTemplate.svg"));
  trayImage.setTemplateImage(true);
  tray = new Tray(trayImage);
  tray.setToolTip("UseAgent");
  const refreshTray = (): void => {
    const status = shellStatus ?? runner.getStatus();
    tray?.setContextMenu(
      Menu.buildFromTemplate(trayMenuTemplate(
        {
          runner: status.state,
          image: manifest.image,
          visible: Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()),
        },
        {
          ...menuActions,
        },
        quickAskAvailable,
      )),
    );
  };
  refreshTray();
  setInterval(refreshTray, 1_000).unref();
  configureUpdater(failures);
  await desktopWindow.loadURL(restored ? plane.href : new URL("/login", plane).href);
  if (quickAskStartupStopped()) return;
  const startupQuickAskWindow = new BrowserWindow({
    width: 640,
    height: 144,
    show: false,
    frame: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    backgroundColor: "#18181b",
    webPreferences: {
      preload: join(app.getAppPath(), "dist", "quick-ask-preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      webviewTag: false,
      allowRunningInsecureContent: false,
      experimentalFeatures: false,
    },
  });
  await activateQuickAsk(startupQuickAskWindow);
  if (quickAskStartupStopped()) {
    destroyQuickAsk();
    return;
  }
  refreshApplicationMenu();
  if (quickAskAvailable) applyQuickAskShortcut();
}

const logging = afterSingleInstanceLock(app.requestSingleInstanceLock(), () => {
  const logsDirectory = app.getPath("logs");
  const logWriter = createLogFileWriter(join(logsDirectory, "main.log"));
  logWriter.prepare();
  mirrorConsoleToFile(logWriter);
  const failures = createMainProcessFailureReporter(console.error.bind(console));
  // The monitor event only observes: the main process keeps its default handling of an uncaught exception.
  registerMainProcessFailureMonitor(process, failures);
  return { failures, logsDirectory };
});

if (!logging) {
  app.quit();
} else {
  app.on("second-instance", (_event, argv) => {
    const callback = argv.find(argument => argument.startsWith("useagent:"));
    if (callback) completeSignIn(callback);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
      mainWindow.focus();
    }
  });
  app.whenReady().then(() => startDesktop(logging.logsDirectory, logging.failures)).catch((error: unknown) => {
    handleStartupFailure(
      error,
      logging.failures,
      () => dialog.showErrorBox("UseAgent could not start", desktopLoadErrorMessage(error)),
      () => app.quit(),
    );
  });
}

app.on("window-all-closed", () => {
  if (!keepRunningInBackground) app.quit();
});
