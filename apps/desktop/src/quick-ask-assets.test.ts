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

/** Runs the quick ask page script against a stand-in field, status line and bridge. */
function quickAskPage(text: string) {
  const listeners = new Map<string, (event: unknown) => unknown>();
  const page = {
    answer: "busy" as string | Promise<string>,
    submitted: [] as string[],
    focusCalls: 0,
    draftsStarted: 0,
    onOpen: undefined as (() => void) | undefined,
    onTaken: undefined as ((text: string) => void) | undefined,
    prompt: {
      value: text,
      focus: () => { page.focusCalls += 1; },
      addEventListener: (type: string, listener: (event: unknown) => unknown) => { listeners.set(type, listener); },
    },
    status: { textContent: "Enter to start, Esc to close" },
    press: async (event: unknown) => { await listeners.get("keydown")?.(event); },
    type: (value: string) => {
      page.prompt.value = value;
      listeners.get("input")?.({});
    },
  };
  const quickAsk = {
    submit: async (value: string) => { page.submitted.push(value); return page.answer; },
    close: () => undefined,
    draftStarted: () => { page.draftsStarted += 1; },
    onOpen: (callback: () => void) => { page.onOpen = callback; },
    onTaken: (callback: (text: string) => void) => { page.onTaken = callback; },
  };
  Function("document", "window", asset("quick-ask-renderer.js"))(
    { getElementById: (id: string) => (id === "status" ? page.status : page.prompt) },
    { useagentQuickAsk: quickAsk },
  );
  return page;
}

test("the window keeps an accepted quick ask, says it is waiting, and clears once New thread takes it", async () => {
  const page = quickAskPage("draft from before I switched apps");
  const { prompt, status, submitted } = page;
  const onKeyDown = page.press;
  const enter = { key: "Enter", shiftKey: false, isComposing: false, keyCode: 13, preventDefault: () => undefined };

  page.onOpen?.();
  expect(prompt.value).toBe("draft from before I switched apps");
  expect(page.focusCalls).toBe(1);

  // Refused while an earlier quick ask waits: the text stays, and the status line says why.
  await onKeyDown(enter);
  expect(submitted).toEqual(["draft from before I switched apps"]);
  expect(prompt.value).toBe("draft from before I switched apps");
  expect(status.textContent).toBe("Not sent yet. An earlier quick ask is still waiting for New thread.");

  // Too long: the whole text stays, and the status line says so.
  page.answer = "too-long";
  await onKeyDown(enter);
  expect(prompt.value).toBe("draft from before I switched apps");
  expect(status.textContent).toBe("Too long to send. Shorten it and press Enter again.");

  // Signed out, typed in another workspace, or the workspace could not be checked: the text stays,
  // and the status line says what to do.
  page.answer = "signed-out";
  await onKeyDown(enter);
  expect(prompt.value).toBe("draft from before I switched apps");
  expect(status.textContent).toBe("Not sent yet. Sign in to a workspace in UseAgent, then press Enter again.");
  page.answer = "changed";
  await onKeyDown(enter);
  expect(prompt.value).toBe("draft from before I switched apps");
  expect(status.textContent).toBe("Not sent yet. This was typed in another workspace. Press Enter to send it to the one open now.");
  page.answer = "unchecked";
  await onKeyDown(enter);
  expect(prompt.value).toBe("draft from before I switched apps");
  expect(status.textContent).toBe("Not sent yet. Press Enter again to send it to the workspace open now.");
  page.answer = "failed";
  await onKeyDown(enter);
  expect(prompt.value).toBe("draft from before I switched apps");
  expect(status.textContent).toBe("Not sent yet. Something went wrong. Press Enter to try again.");

  // Accepted: the text stays, and the status line says it waits for New thread in this workspace.
  page.answer = "accepted";
  await onKeyDown(enter);
  expect(prompt.value).toBe("draft from before I switched apps");
  expect(status.textContent).toBe("Waiting. It starts the next time New thread opens in the workspace you sent it from.");

  // New thread took it: the field clears and the hint comes back.
  page.onTaken?.("draft from before I switched apps");
  expect(prompt.value).toBe("");
  expect(status.textContent).toBe("Enter to start, Esc to close");

  // Edited after sending: the newer words stay when the earlier quick ask is taken.
  prompt.value = "first ask";
  await onKeyDown(enter);
  prompt.value = "first ask, edited";
  page.onTaken?.("first ask");
  expect(prompt.value).toBe("first ask, edited");
  expect(status.textContent).toBe("Enter to start, Esc to close");
});

test("one Enter at a time: another Enter or a held key waits until the first answer is on the status line", async () => {
  const page = quickAskPage("Plan typed in workspace A");
  const enter = { key: "Enter", shiftKey: false, isComposing: false, keyCode: 13, preventDefault: () => undefined };
  const firstAnswer = Promise.withResolvers<string>();
  page.answer = firstAnswer.promise;
  const first = page.press(enter);
  await page.press(enter);
  await page.press({ ...enter, repeat: true });
  expect(page.submitted).toEqual(["Plan typed in workspace A"]);
  firstAnswer.resolve("changed");
  await first;
  expect(page.status.textContent).toBe("Not sent yet. This was typed in another workspace. Press Enter to send it to the one open now.");
  // The warning is up: a key still held down does not answer it, a fresh Enter does.
  page.answer = "accepted";
  await page.press({ ...enter, repeat: true });
  expect(page.submitted).toHaveLength(1);
  await page.press(enter);
  expect(page.submitted).toHaveLength(2);
  expect(page.status.textContent).toBe("Waiting. It starts the next time New thread opens in the workspace you sent it from.");
});

test("the window tells the app when a new draft starts in an empty field, and only then", () => {
  const page = quickAskPage("");
  page.type("H");
  page.type("Hello");
  expect(page.draftsStarted).toBe(1);
  // Emptied and typed again: a new draft. Spaces alone are not one.
  page.type("");
  page.type("  ");
  expect(page.draftsStarted).toBe(1);
  page.type("  New");
  expect(page.draftsStarted).toBe(2);
  // New thread took it and the field cleared: the next words start a new draft.
  page.onTaken?.("New");
  expect(page.prompt.value).toBe("");
  page.type("x");
  expect(page.draftsStarted).toBe(3);
  // Taken while edited: the words stay, and so does the draft they belong to.
  page.type("first ask, edited");
  page.onTaken?.("first ask");
  page.type("first ask, edited more");
  expect(page.draftsStarted).toBe(3);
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
  const keep = main.indexOf('if (kept !== "accepted" ||', submit);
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
  expect(main.indexOf("trusted(event, plane.origin);", take)).toBeGreaterThan(take);
  expect(main.indexOf("return quickAskInbox.peek(", take)).toBeGreaterThan(take);
  expect(main).not.toContain("quickAskInbox.take()");
  const clearWindow = main.indexOf("const clearQuickAskWindow = (text: string): void => {");
  const clear = main.indexOf("webContents.send(desktopChannels.quickAskTaken, text);", clearWindow);
  const confirm = main.indexOf("ipcMain.on(desktopChannels.confirmQuickAsk, (event, value: unknown) => {");
  const trust = main.indexOf("trusted(event, plane.origin);", confirm);
  const release = main.indexOf('if (typeof value === "string" && quickAskInbox.confirm(value)) clearQuickAskWindow(value);', trust);
  expect(clearWindow).toBeGreaterThan(-1);
  expect(clear).toBeGreaterThan(clearWindow);
  expect(confirm).toBeGreaterThan(clear);
  expect(trust).toBeGreaterThan(confirm);
  expect(release).toBeGreaterThan(trust);
});

test("a quick ask is kept for the main window's own account and workspace, next to this plane's sign-in", () => {
  const main = asset("src/main.ts");
  expect(main).toContain('join(app.getPath("userData"), `quick-ask.${authScope(plane.origin)}.json`)');
  // Every workspace check reads the main window's cookies, and is not trusted across a page load there; what
  // the member sees is not read while a page loads, while New thread's own check may run as its page loads.
  const check = main.indexOf("return withoutPageLoad(");
  expect(main.indexOf("() => readQuickAskIdentity(plane, (url) => window.webContents.session.cookies.get({ url })),", check))
    .toBeGreaterThan(check);
  expect(main.indexOf("() => (!whileLoading && window.webContents.isLoadingMainFrame() ? null : mainPageLoads),", check))
    .toBeGreaterThan(check);
  expect(main).toContain("{ shown: mainWindowWorkspace(false), signedIn: mainWindowWorkspace(true) }");
  const loads = main.indexOf('desktopWindow.webContents.on("did-start-navigation", (details) => {');
  expect(main.indexOf("if (details.isMainFrame && !details.isSameDocument) mainPageLoads += 1;", loads)).toBeGreaterThan(loads);
  // Opening notes the workspace shown; a draft started in it belongs there, as only the quick ask window says.
  const open = main.indexOf("const openQuickAsk = (): void =>");
  const opened = main.indexOf("quickAskInbox.opened();", open);
  expect(opened).toBeGreaterThan(open);
  expect(main.indexOf("currentQuickAskWindow.webContents.send(desktopChannels.quickAskOpen)", opened)).toBeGreaterThan(opened);
  const drafting = main.indexOf("ipcMain.on(desktopChannels.quickAskDraftStarted, (event) => {");
  expect(main.indexOf("if (trustedQuickAsk(event)) quickAskInbox.draftStarted();", drafting)).toBeGreaterThan(drafting);
  // Elsewhere the member is told once for each waiting quick ask, and may delete that one only; Escape keeps it.
  expect(main).toContain("if (toldAbout === drop) return;");
  expect(main).toContain('buttons: ["Keep it", "Delete it"]');
  expect(main).toContain("cancelId: 0");
  expect(main).toContain("if (response === 1 && drop()) clearQuickAskWindow(text);");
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
  // Too long, busy, signed out or failed: the window hears why, and keeps the text.
  const tooLong = main.indexOf('if (!prompt) return typeof value === "string" && value.trim() ? "too-long" : "refused";', submitGuard);
  const keepWaiting = main.indexOf('if (kept !== "accepted" || !mainWindow || mainWindow.isDestroyed() || currentQuickAskWindow.isDestroyed()) return kept;', tooLong);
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
