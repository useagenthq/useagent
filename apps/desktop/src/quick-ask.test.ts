import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  changeQuickAskShortcut,
  createQuickAskInbox,
  DEFAULT_QUICK_ASK_SHORTCUT,
  QUICK_ASK_PROMPT_MAX_CHARS,
  QUICK_ASK_PROMPT_MAX_BYTES,
  quickAskRegistrationFailure,
  quickAskShortcutChoices,
  readQuickAskShortcut,
  registerQuickAskShortcut,
  shouldDestroyQuickAskWindow,
  trustedQuickAskSender,
  validateQuickAskPrompt,
  writeQuickAskShortcut,
} from "./quick-ask";

async function beforeDeadline<T>(promise: Promise<T>): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_resolve, reject) => setTimeout(() => reject(new Error("test deadline exceeded")), 1_000)),
  ]);
}

describe("quick ask shortcuts", () => {
  test("shows plain platform labels including Off", () => {
    expect(quickAskShortcutChoices("darwin").map((choice) => choice.label)).toEqual([
      "Cmd+Shift+Space",
      "Option+Shift+Space",
      "Cmd+Option+Shift+Space",
      "Off",
    ]);
    expect(quickAskShortcutChoices("linux").map((choice) => choice.label)).toEqual([
      "Ctrl+Shift+Space",
      "Alt+Shift+Space",
      "Ctrl+Alt+Shift+Space",
      "Off",
    ]);
    expect(quickAskShortcutChoices("win32")[2]?.label).toBe("Ctrl+Alt+Shift+Space");
  });

  test("registers a shortcut, reports a collision, and leaves Off unregistered", () => {
    const calls: string[] = [];
    expect(registerQuickAskShortcut(DEFAULT_QUICK_ASK_SHORTCUT, (value) => { calls.push(value); return true; })).toBe(true);
    expect(registerQuickAskShortcut("Alt+Shift+Space", () => false)).toBe(false);
    expect(registerQuickAskShortcut("off", () => { throw new Error("must not register Off"); })).toBe(true);
    expect(calls).toEqual(["CommandOrControl+Shift+Space"]);
    expect(quickAskRegistrationFailure(DEFAULT_QUICK_ASK_SHORTCUT, "darwin")).toEqual({
      title: "Quick ask shortcut unavailable",
      message: "Cmd+Shift+Space is already in use. Change or turn off the shortcut in File > Quick ask shortcut.",
    });
  });

  test("registers a new shortcut before unregistering the previous shortcut", () => {
    const calls: string[] = [];
    expect(changeQuickAskShortcut(DEFAULT_QUICK_ASK_SHORTCUT, "Alt+Shift+Space", (value) => {
      calls.push(`register ${value}`);
      return true;
    }, (value) => {
      calls.push(`unregister ${value}`);
    })).toEqual({ accepted: true, shortcut: "Alt+Shift+Space" });
    expect(calls).toEqual([
      "register Alt+Shift+Space",
      "unregister CommandOrControl+Shift+Space",
    ]);
  });

  test("keeps the previous shortcut untouched when the new one is unavailable", () => {
    const calls: string[] = [];
    expect(changeQuickAskShortcut(DEFAULT_QUICK_ASK_SHORTCUT, "Alt+Shift+Space", (value) => {
      calls.push(`register ${value}`);
      return false;
    }, (value) => {
      calls.push(`unregister ${value}`);
    })).toEqual({ accepted: false, shortcut: DEFAULT_QUICK_ASK_SHORTCUT });
    expect(calls).toEqual(["register Alt+Shift+Space"]);
  });

  test("turns Off by unregistering the current shortcut without registering", () => {
    const calls: string[] = [];
    expect(changeQuickAskShortcut(DEFAULT_QUICK_ASK_SHORTCUT, "off", () => {
      throw new Error("must not register Off");
    }, (value) => {
      calls.push(`unregister ${value}`);
    })).toEqual({ accepted: true, shortcut: "off" });
    expect(calls).toEqual(["unregister CommandOrControl+Shift+Space"]);
  });

  test("keeps the current shortcut without registration calls", () => {
    expect(changeQuickAskShortcut(DEFAULT_QUICK_ASK_SHORTCUT, DEFAULT_QUICK_ASK_SHORTCUT, () => {
      throw new Error("must not register the current shortcut");
    }, () => {
      throw new Error("must not unregister the current shortcut");
    })).toEqual({ accepted: true, shortcut: DEFAULT_QUICK_ASK_SHORTCUT });
  });

  test("registers a shortcut when the current choice is Off", () => {
    const calls: string[] = [];
    expect(changeQuickAskShortcut("off", "Alt+Shift+Space", (value) => {
      calls.push(`register ${value}`);
      return true;
    }, (value) => {
      calls.push(`unregister ${value}`);
    })).toEqual({ accepted: true, shortcut: "Alt+Shift+Space" });
    expect(calls).toEqual(["register Alt+Shift+Space"]);
  });

  test("destroys quick ask exactly when the main window really closes", () => {
    expect(shouldDestroyQuickAskWindow(false, false)).toBe(true);
    expect(shouldDestroyQuickAskWindow(true, false)).toBe(false);
    expect(shouldDestroyQuickAskWindow(true, true)).toBe(true);
  });
});

describe("quick ask settings", () => {
  test("missing, corrupt, non-object, and unknown settings fall back to the default", async () => {
    const directory = await beforeDeadline(mkdtemp(join(tmpdir(), "quick-ask-settings-")));
    const file = join(directory, "desktop-settings.json");
    expect(await beforeDeadline(readQuickAskShortcut(file))).toBe(DEFAULT_QUICK_ASK_SHORTCUT);
    for (const contents of [
      "not json",
      "[]",
      '{"quickAskShortcut":"unknown"}',
      '{"quickAskShortcut":"CommandOrControl+Shift+K"}',
      '{"quickAskShortcut":"CommandOrControl+Shift+L"}',
    ]) {
      await beforeDeadline(writeFile(file, contents));
      expect(await beforeDeadline(readQuickAskShortcut(file))).toBe(DEFAULT_QUICK_ASK_SHORTCUT);
    }
  });

  test("persists explicit Off with a private atomic replacement", async () => {
    const directory = await beforeDeadline(mkdtemp(join(tmpdir(), "quick-ask-settings-")));
    const file = join(directory, "desktop-settings.json");
    await beforeDeadline(writeQuickAskShortcut(file, "off"));
    expect(await beforeDeadline(readQuickAskShortcut(file))).toBe("off");
    expect(JSON.parse(await beforeDeadline(readFile(file, "utf8")))).toEqual({ quickAskShortcut: "off" });
    expect((await beforeDeadline(stat(file))).mode & 0o777).toBe(0o600);
  });

  test("rejects an unknown value instead of writing it", async () => {
    const directory = await beforeDeadline(mkdtemp(join(tmpdir(), "quick-ask-settings-")));
    const file = join(directory, "desktop-settings.json");
    await expect(beforeDeadline(writeQuickAskShortcut(file, "bad" as never))).rejects.toThrow("Invalid quick ask shortcut.");
    await expect(beforeDeadline(readFile(file, "utf8"))).rejects.toThrow();
  });

  test("removes its temporary file when the atomic replacement fails", async () => {
    const directory = await beforeDeadline(mkdtemp(join(tmpdir(), "quick-ask-settings-")));
    const file = join(directory, "desktop-settings.json");
    await beforeDeadline(mkdir(file));
    await expect(beforeDeadline(writeQuickAskShortcut(file, "off"))).rejects.toThrow();
    expect(await beforeDeadline(readdir(directory))).toEqual(["desktop-settings.json"]);
  });
});

describe("quick ask prompt and inbox", () => {
  test("accepts trimmed text through the backend character cap", () => {
    expect(validateQuickAskPrompt("  ask this  ")).toBe("ask this");
    expect(validateQuickAskPrompt("x".repeat(QUICK_ASK_PROMPT_MAX_CHARS))).toHaveLength(QUICK_ASK_PROMPT_MAX_CHARS);
  });

  test("rejects non-text, empty text, and text over either backend cap", () => {
    expect(validateQuickAskPrompt(42)).toBeNull();
    expect(validateQuickAskPrompt(" \n\t ")).toBeNull();
    expect(validateQuickAskPrompt("x".repeat(QUICK_ASK_PROMPT_MAX_CHARS + 1))).toBeNull();
    expect(validateQuickAskPrompt("😀".repeat(Math.floor(QUICK_ASK_PROMPT_MAX_BYTES / 4) + 1))).toBeNull();
  });

  test("returns pending text once before expiry", () => {
    let now = 10;
    const inbox = createQuickAskInbox(60_000, () => now);
    inbox.put("once");
    now = 60_009;
    expect(inbox.take()).toBe("once");
    expect(inbox.take()).toBeNull();
  });

  test("never overwrites a prompt the page has not taken; takes the next one after", () => {
    let now = 10;
    const inbox = createQuickAskInbox(60_000, () => now);
    expect(inbox.put("first")).toBe(true);
    expect(inbox.put("second")).toBe(false);
    expect(inbox.take()).toBe("first");
    expect(inbox.put("second")).toBe(true);
    expect(inbox.take()).toBe("second");
    expect(inbox.put("stale")).toBe(true);
    now = 60_010;
    expect(inbox.put("after expiry")).toBe(true);
    expect(inbox.take()).toBe("after expiry");
  });

  test("drops text at expiry and clears it", () => {
    let now = 10;
    const inbox = createQuickAskInbox(60_000, () => now);
    inbox.put("stale");
    now = 60_010;
    expect(inbox.take()).toBeNull();
    now = 10;
    expect(inbox.take()).toBeNull();
  });
});

describe("quick ask IPC trust", () => {
  const valid = {
    senderIsQuickAsk: true,
    frameIsMainFrame: true,
    frameUrl: "file:///app/quick-ask.html",
    expectedUrl: "file:///app/quick-ask.html",
  };

  test("accepts only the quick ask main frame at its exact file URL", () => {
    expect(trustedQuickAskSender(valid)).toBe(true);
    expect(trustedQuickAskSender({ ...valid, senderIsQuickAsk: false })).toBe(false);
    expect(trustedQuickAskSender({ ...valid, frameIsMainFrame: false })).toBe(false);
    expect(trustedQuickAskSender({ ...valid, frameUrl: "file:///app/other.html" })).toBe(false);
  });
});
