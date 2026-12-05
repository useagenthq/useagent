import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

function asset(name: string): string {
  const file = join(import.meta.dir, "..", name);
  expect(existsSync(file)).toBe(true);
  return readFileSync(file, "utf8");
}

test("quick ask page has local assets, strict policy, and literal copy", () => {
  const html = asset("quick-ask.html");
  expect(html).toContain("default-src 'none'");
  expect(html).toContain("script-src 'self'");
  expect(html).toContain('src="quick-ask-renderer.js"');
  expect(html).toContain('href="quick-ask.css"');
  expect(html).toContain('placeholder="Ask UseAgent"');
  expect(html).toContain('<p id="status" role="status">Enter to start, Esc to close</p>');
  // No maxlength: a long paste stays whole and the window says it is too long, instead of cutting it silently.
  expect(html).not.toContain("maxlength");
  expect(html).not.toContain("<script>");
  expect(html).not.toContain("<style>");
});

test("quick ask renderer closes on Escape, submits Enter, keeps Shift+Enter, and waits for IME composition", () => {
  const renderer = asset("quick-ask-renderer.js");
  expect(renderer).toContain('event.key === "Escape"');
  expect(renderer).toContain("window.useagentQuickAsk.close()");
  expect(renderer).toContain('event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229');
  expect(renderer).toContain("await window.useagentQuickAsk.submit(text)");
});

test("quick ask focuses from the explicit open message and keeps an unsent draft", () => {
  const preload = asset("src/quick-ask-preload.ts");
  const renderer = asset("quick-ask-renderer.js");
  const desktopApi = asset("src/desktop-api.ts");
  expect(desktopApi).toContain('quickAskOpen: "useagent-desktop:quick-ask-open"');
  expect(preload).toContain("onOpen: (callback: () => void)");
  expect(preload).toContain("ipcRenderer.on(desktopChannels.quickAskOpen, () => callback())");
  expect(renderer).toContain("window.useagentQuickAsk.onOpen(() => prompt.focus())");
  expect(renderer).not.toContain('addEventListener("visibilitychange"');
  expect(renderer).not.toContain('window.addEventListener("focus"');
});

test("the window keeps an accepted quick ask, says it is waiting, and clears once New thread takes it", async () => {
  const renderer = asset("quick-ask-renderer.js");
  let onOpen: (() => void) | undefined;
  let onTaken: ((text: string) => void) | undefined;
  let onKeyDown: ((event: unknown) => Promise<void>) | undefined;
  let focusCalls = 0;
  let answer = "busy";
  const submitted: string[] = [];
  const prompt = {
    value: "draft from before I switched apps",
    focus: () => { focusCalls += 1; },
    addEventListener: (_type: string, listener: (event: unknown) => Promise<void>) => { onKeyDown = listener; },
  };
  const status = { textContent: "Enter to start, Esc to close" };
  const quickAsk = {
    submit: async (text: string) => { submitted.push(text); return answer; },
    close: () => undefined,
    onOpen: (callback: () => void) => { onOpen = callback; },
    onTaken: (callback: (text: string) => void) => { onTaken = callback; },
  };
  Function("document", "window", renderer)(
    { getElementById: (id: string) => (id === "status" ? status : prompt) },
    { useagentQuickAsk: quickAsk },
  );
  const enter = { key: "Enter", shiftKey: false, isComposing: false, keyCode: 13, preventDefault: () => undefined };

  onOpen?.();
  expect(prompt.value).toBe("draft from before I switched apps");
  expect(focusCalls).toBe(1);

  // Refused while an earlier quick ask waits: the text stays, and the status line says why.
  await onKeyDown?.(enter);
  expect(submitted).toEqual(["draft from before I switched apps"]);
  expect(prompt.value).toBe("draft from before I switched apps");
  expect(status.textContent).toBe("Not sent yet. An earlier quick ask is still waiting for New thread.");

  // Too long: the whole text stays, and the status line says so.
  answer = "too-long";
  await onKeyDown?.(enter);
  expect(prompt.value).toBe("draft from before I switched apps");
  expect(status.textContent).toBe("Too long to send. Shorten it and press Enter again.");

  // Accepted: the text stays, and the status line says it waits for New thread.
  answer = "accepted";
  await onKeyDown?.(enter);
  expect(prompt.value).toBe("draft from before I switched apps");
  expect(status.textContent).toBe("Waiting for New thread. It starts the next time New thread opens.");

  // New thread took it: the field clears and the hint comes back.
  onTaken?.("draft from before I switched apps");
  expect(prompt.value).toBe("");
  expect(status.textContent).toBe("Enter to start, Esc to close");

  // Edited after sending: the newer words stay when the earlier quick ask is taken.
  prompt.value = "first ask";
  await onKeyDown?.(enter);
  prompt.value = "first ask, edited";
  onTaken?.("first ask");
  expect(prompt.value).toBe("first ask, edited");
  expect(status.textContent).toBe("Enter to start, Esc to close");
});

test("quick ask styles include neutral light and dark modes", () => {
  const css = asset("quick-ask.css");
  expect(css).toContain("font-family: -apple-system");
  expect(css).toContain("@media (prefers-color-scheme: dark)");
});

test("the package includes every quick ask asset and builds its preload", () => {
  const builder = asset("electron-builder.config.cjs");
  const packageJson = asset("package.json");
  for (const name of ["quick-ask.html", "quick-ask.css", "quick-ask-renderer.js"]) {
    expect(builder).toContain(`"${name}"`);
  }
  expect(packageJson).toContain("src/quick-ask-preload.ts");
  expect(packageJson).toContain("dist/quick-ask-preload.cjs");
});

test("a quick ask never moves the main window off another page, such as an artifact with unsaved edits; it waits", () => {
  const main = asset("src/main.ts");
  // No page is navigated away from: unsaved work there (an artifact being edited, a settings form) stays.
  expect(main).not.toContain('loadURL(new URL("/agent/new", plane)');
  const submit = main.indexOf("ipcMain.handle(desktopChannels.quickAskSubmit");
  const keep = main.indexOf('if (!quickAskInbox.put(prompt)) return "busy";', submit);
  // Off New thread: the window stays up with its waiting status, and the main window is left as it is.
  const waits = main.indexOf('if (!showsNewThread(mainWindow.webContents.getURL(), new URL("/agent/new", plane))) return "accepted";', keep);
  const hide = main.indexOf("currentQuickAskWindow.hide();", waits);
  const notify = main.indexOf("mainWindow.webContents.send(desktopChannels.quickAskWaiting);", hide);
  const handedOver = main.indexOf('return "accepted";', notify);
  expect(submit).toBeGreaterThan(-1);
  expect(keep).toBeGreaterThan(submit);
  expect(waits).toBeGreaterThan(keep);
  expect(hide).toBeGreaterThan(waits);
  expect(notify).toBeGreaterThan(hide);
  expect(handedOver).toBeGreaterThan(notify);
});

test("the page only reads the waiting quick ask; its confirm lets it go and clears the window", () => {
  const main = asset("src/main.ts");
  const take = main.indexOf("ipcMain.handle(desktopChannels.takeQuickAsk");
  expect(main.indexOf("return quickAskInbox.peek();", take)).toBeGreaterThan(take);
  expect(main).not.toContain("quickAskInbox.take()");
  const confirm = main.indexOf("ipcMain.on(desktopChannels.confirmQuickAsk, (event, value: unknown) => {");
  const trust = main.indexOf("trusted(event, plane.origin);", confirm);
  const release = main.indexOf("quickAskInbox.confirm(value)", trust);
  const clear = main.indexOf("webContents.send(desktopChannels.quickAskTaken, value);", release);
  expect(confirm).toBeGreaterThan(-1);
  expect(trust).toBeGreaterThan(confirm);
  expect(release).toBeGreaterThan(trust);
  expect(clear).toBeGreaterThan(release);
});

test("the quick ask window is hardened, cursor-centered, hidden, and never puts text in the URL", () => {
  const main = asset("src/main.ts");
  expect(main).toContain("contextIsolation: true");
  expect(main).toContain("sandbox: true");
  expect(main).toContain("nodeIntegration: false");
  expect(main).toContain("webSecurity: true");
  expect(main).toContain('webContents.on("will-navigate", event => event.preventDefault())');
  expect(main).toContain('webContents.on("will-redirect", event => event.preventDefault())');
  expect(main).toContain('setWindowOpenHandler(() => ({ action: "deny" }))');
  expect(main).toContain("screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea");
  expect(main).toContain('if (process.platform === "darwin") app.focus({ steal: true });');
  expect(main).toContain("skipTransformProcessType: true");
  expect(main).toContain('showsNewThread(mainWindow.webContents.getURL(), new URL("/agent/new", plane))');
  expect(main).not.toContain("searchParams.set");
});

test("quick ask activation waits for verified navigation and load failures stay disabled", () => {
  const main = asset("src/main.ts");
  const restore = main.indexOf("const restored = await signIn.restore()");
  const load = main.indexOf("await desktopWindow.loadURL(restored ?", restore);
  // The tray and the updater start before the first load, as on main, so a quick ask
  // failure or an early return after the load never skips them.
  const tray = main.indexOf("tray = new Tray(trayImage)", restore);
  const updater = main.indexOf("configureUpdater(failures);", tray);
  expect(tray).toBeGreaterThan(restore);
  expect(updater).toBeGreaterThan(tray);
  expect(load).toBeGreaterThan(updater);
  expect(main.indexOf("tray = new Tray(trayImage)", load)).toBe(-1);
  const firstStartupGuard = main.indexOf("if (quickAskStartupStopped()) return;", load);
  const quickAskConstruction = main.indexOf("const startupQuickAskWindow = new BrowserWindow", firstStartupGuard);
  const quickAskActivation = main.indexOf("await activateQuickAsk(startupQuickAskWindow)", quickAskConstruction);
  const secondStartupGuard = main.indexOf("if (quickAskStartupStopped()) {", quickAskActivation);
  const menu = main.indexOf("refreshApplicationMenu()", secondStartupGuard);
  const shortcut = main.indexOf("if (quickAskAvailable) applyQuickAskShortcut()", menu);
  expect(restore).toBeGreaterThan(-1);
  expect(load).toBeGreaterThan(restore);
  expect(firstStartupGuard).toBeGreaterThan(load);
  expect(quickAskConstruction).toBeGreaterThan(firstStartupGuard);
  expect(quickAskActivation).toBeGreaterThan(quickAskConstruction);
  expect(secondStartupGuard).toBeGreaterThan(quickAskActivation);
  expect(menu).toBeGreaterThan(secondStartupGuard);
  expect(shortcut).toBeGreaterThan(menu);
  expect(main).toContain("destroyingQuickAsk || quitting || !mainWindow || mainWindow.isDestroyed()");
  expect(main).toContain('console.error("quick ask window failed to load:", error)');
  expect(main).toContain("if (!destroyingQuickAsk) console.error");
  expect(main).toContain("if (!quickAskAvailable) return");
});

test("closing the real main window destroys quick ask and clears the stale reference", () => {
  const main = asset("src/main.ts");
  expect(main).toContain('desktopWindow.on("close", (event) =>');
  expect(main).toContain("shouldDestroyQuickAskWindow(keepRunningInBackground, quitting)");
  expect(main).toContain("destroyQuickAsk()");
  expect(main).toContain('desktopWindow.on("closed", () =>');
  expect(main).toContain("if (mainWindow === desktopWindow) mainWindow = undefined");
  const submitHandler = main.indexOf("ipcMain.handle(desktopChannels.quickAskSubmit");
  const submitGuard = main.indexOf('|| !currentQuickAskWindow || currentQuickAskWindow.isDestroyed()) return "refused";', submitHandler);
  // Too long or busy: the window hears why, and keeps the text.
  const tooLong = main.indexOf('if (!prompt) return typeof value === "string" && value.trim() ? "too-long" : "refused";', submitGuard);
  const keepWaiting = main.indexOf('if (!quickAskInbox.put(prompt)) return "busy";', tooLong);
  expect(tooLong).toBeGreaterThan(submitGuard);
  const hide = main.indexOf("currentQuickAskWindow.hide();", keepWaiting);
  expect(submitHandler).toBeGreaterThan(-1);
  expect(submitGuard).toBeGreaterThan(submitHandler);
  expect(keepWaiting).toBeGreaterThan(submitGuard);
  expect(hide).toBeGreaterThan(keepWaiting);
});

test("quitting waits for a pending shortcut setting write along with the runner", () => {
  const main = asset("src/main.ts");
  const write = main.indexOf("let settingsWrite = Promise.resolve();");
  const quit = main.indexOf('app.on("before-quit"', write);
  expect(write).toBeGreaterThan(-1);
  expect(quit).toBeGreaterThan(write);
  expect(main.indexOf("await Promise.all([runner.stop(), settingsWrite]);", quit)).toBeGreaterThan(quit);
  expect(main.indexOf("let settingsWrite", write + 1)).toBe(-1);
});

test("quick ask teardown disables availability, refreshes the menu, and registers IPC once", () => {
  const main = asset("src/main.ts");
  const destroy = main.indexOf("const destroyQuickAsk = (): void =>");
  const activation = main.indexOf("const activateQuickAsk = async");
  const closeHandler = main.indexOf("ipcMain.on(desktopChannels.quickAskClose");
  const submitHandler = main.indexOf("ipcMain.handle(desktopChannels.quickAskSubmit");
  expect(destroy).toBeGreaterThan(-1);
  expect(main.indexOf("destroyingQuickAsk = true", destroy)).toBeGreaterThan(destroy);
  expect(main.indexOf("quickAskAvailable = false", destroy)).toBeGreaterThan(destroy);
  expect(main.indexOf("if (!quitting) refreshApplicationMenu()", destroy)).toBeGreaterThan(destroy);
  expect(closeHandler).toBeGreaterThan(destroy);
  expect(submitHandler).toBeGreaterThan(closeHandler);
  expect(activation).toBeGreaterThan(submitHandler);
  expect(main.indexOf("ipcMain.on(desktopChannels.quickAskClose", closeHandler + 1)).toBe(-1);
  expect(main.indexOf("ipcMain.handle(desktopChannels.quickAskSubmit", submitHandler + 1)).toBe(-1);
  expect(main).not.toContain("ipcMain.on(desktopChannels.quickAskSubmit");
});

test("opening quick ask sends the open message before showing and focusing the window", () => {
  const main = asset("src/main.ts");
  const start = main.indexOf("const openQuickAsk = (): void =>");
  const signal = main.indexOf("currentQuickAskWindow.webContents.send(desktopChannels.quickAskOpen)", start);
  const show = main.indexOf("currentQuickAskWindow.show()", start);
  const focus = main.indexOf("currentQuickAskWindow.focus()", start);
  expect(start).toBeGreaterThan(-1);
  expect(signal).toBeGreaterThan(start);
  expect(show).toBeGreaterThan(signal);
  expect(focus).toBeGreaterThan(show);
});

test("the standard application menu is installed before manifest loading", () => {
  const main = asset("src/main.ts");
  const start = main.indexOf("async function startDesktop");
  const settings = main.indexOf("await readQuickAskShortcut(settingsFile)", start);
  const menu = main.indexOf("Menu.setApplicationMenu", start);
  const manifest = main.indexOf("await loadManifest", start);
  expect(start).toBeGreaterThan(-1);
  expect(settings).toBeGreaterThan(start);
  expect(menu).toBeGreaterThan(settings);
  expect(manifest).toBeGreaterThan(menu);
});
