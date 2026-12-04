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
  expect(html).toContain("Enter to start, Esc to close");
  expect(html).toContain('maxlength="64000"');
  expect(html).not.toContain("<script>");
  expect(html).not.toContain("<style>");
});

test("quick ask renderer closes on Escape, submits Enter, keeps Shift+Enter, and waits for IME composition", () => {
  const renderer = asset("quick-ask-renderer.js");
  expect(renderer).toContain('event.key === "Escape"');
  expect(renderer).toContain("window.useagentQuickAsk.close()");
  expect(renderer).toContain('event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229');
  expect(renderer).toContain("window.useagentQuickAsk.submit(prompt.value)");
  expect(renderer).toContain('prompt.value = ""');
});

test("quick ask clears and focuses from the explicit open message", () => {
  const preload = asset("src/quick-ask-preload.ts");
  const renderer = asset("quick-ask-renderer.js");
  const desktopApi = asset("src/desktop-api.ts");
  expect(desktopApi).toContain('quickAskOpen: "useagent-desktop:quick-ask-open"');
  expect(preload).toContain("onOpen: (callback: () => void)");
  expect(preload).toContain("ipcRenderer.on(desktopChannels.quickAskOpen, () => callback())");
  expect(renderer).toContain("window.useagentQuickAsk.onOpen(resetAndFocus)");
  expect(renderer).toContain('prompt.value = ""');
  expect(renderer).toContain("prompt.focus()");
  expect(renderer).not.toContain('addEventListener("visibilitychange"');
  expect(renderer).not.toContain('window.addEventListener("focus"');
});

test("quick ask open callback clears a retained draft and focuses the field", () => {
  const renderer = asset("quick-ask-renderer.js");
  let onOpen: (() => void) | undefined;
  let focusCalls = 0;
  const prompt = {
    value: "draft I will throw away",
    focus: () => { focusCalls += 1; },
    addEventListener: () => undefined,
  };
  const quickAsk = {
    submit: () => undefined,
    close: () => undefined,
    onOpen: (callback: () => void) => { onOpen = callback; },
  };
  Function("document", "window", renderer)(
    { getElementById: () => prompt },
    { useagentQuickAsk: quickAsk },
  );

  expect(prompt.value).toBe("draft I will throw away");
  expect(focusCalls).toBe(0);
  expect(onOpen).toBeFunction();
  onOpen?.();
  expect(prompt.value).toBe("");
  expect(focusCalls).toBe(1);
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
  expect(main).toContain('new URL("/agent/new", plane).href');
  expect(main).not.toContain("searchParams.set");
});

test("quick ask activation waits for verified navigation and load failures stay disabled", () => {
  const main = asset("src/main.ts");
  const restore = main.indexOf("const restored = await signIn.restore()");
  const load = main.indexOf("await window.loadURL(restored ?", restore);
  const menu = main.indexOf("refreshApplicationMenu()", load);
  const shortcut = main.indexOf("if (quickAskAvailable) applyQuickAskShortcut()", load);
  expect(restore).toBeGreaterThan(-1);
  expect(load).toBeGreaterThan(restore);
  expect(menu).toBeGreaterThan(load);
  expect(shortcut).toBeGreaterThan(load);
  expect(main).toContain('console.error("quick ask window failed to load:", error)');
  expect(main).toContain("if (!quickAskAvailable) return");
});

test("closing the real main window destroys quick ask and clears the stale reference", () => {
  const main = asset("src/main.ts");
  expect(main).toContain('window.on("close", (event) =>');
  expect(main).toContain("shouldDestroyQuickAskWindow(keepRunningInBackground, quitting)");
  expect(main).toContain("destroyQuickAsk()");
  expect(main).toContain('window.on("closed", () =>');
  expect(main).toContain("if (mainWindow === window) mainWindow = undefined");
  expect(main).toContain("!mainWindow || mainWindow.isDestroyed() || quickAskWindow.isDestroyed()");
});

test("opening quick ask sends the open message before showing and focusing the window", () => {
  const main = asset("src/main.ts");
  const start = main.indexOf("const openQuickAsk = (): void =>");
  const signal = main.indexOf("quickAskWindow.webContents.send(desktopChannels.quickAskOpen)", start);
  const show = main.indexOf("quickAskWindow.show()", start);
  const focus = main.indexOf("quickAskWindow.focus()", start);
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
