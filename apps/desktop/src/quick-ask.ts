import { randomUUID } from "node:crypto";
import { chmod, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { basename, dirname } from "node:path";

export const QUICK_ASK_PROMPT_MAX_CHARS = 64_000;
export const QUICK_ASK_PROMPT_MAX_BYTES = 128 * 1024;
export const DEFAULT_QUICK_ASK_SHORTCUT = "CommandOrControl+Shift+Space";

export const quickAskShortcutValues = [
  DEFAULT_QUICK_ASK_SHORTCUT,
  "Alt+Shift+Space",
  "CommandOrControl+Alt+Shift+Space",
  "off",
] as const;

export type QuickAskShortcut = (typeof quickAskShortcutValues)[number];

/** What the app answers the quick ask window, so it can say why a quick ask was not sent. */
export type QuickAskSubmitResult = "accepted" | "busy" | "too-long" | "refused";

export type QuickAskShortcutChoice = {
  value: QuickAskShortcut;
  label: string;
};

export function quickAskShortcutChoices(platform: NodeJS.Platform): QuickAskShortcutChoice[] {
  const command = platform === "darwin" ? "Cmd" : "Ctrl";
  return [
    { value: DEFAULT_QUICK_ASK_SHORTCUT, label: `${command}+Shift+Space` },
    { value: "Alt+Shift+Space", label: platform === "darwin" ? "Option+Shift+Space" : "Alt+Shift+Space" },
    {
      value: "CommandOrControl+Alt+Shift+Space",
      label: platform === "darwin" ? "Cmd+Option+Shift+Space" : "Ctrl+Alt+Shift+Space",
    },
    { value: "off", label: "Off" },
  ];
}

export function isQuickAskShortcut(value: unknown): value is QuickAskShortcut {
  return typeof value === "string" && quickAskShortcutValues.includes(value as QuickAskShortcut);
}

export async function readQuickAskShortcut(file: string): Promise<QuickAskShortcut> {
  try {
    const parsed = JSON.parse(await readFile(file, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return DEFAULT_QUICK_ASK_SHORTCUT;
    const value = (parsed as { quickAskShortcut?: unknown }).quickAskShortcut;
    return isQuickAskShortcut(value) ? value : DEFAULT_QUICK_ASK_SHORTCUT;
  } catch {
    return DEFAULT_QUICK_ASK_SHORTCUT;
  }
}

export async function writeQuickAskShortcut(file: string, value: QuickAskShortcut): Promise<void> {
  if (!isQuickAskShortcut(value)) throw new Error("Invalid quick ask shortcut.");
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${dirname(file)}/.${basename(file)}.${process.pid}.${randomUUID()}`;
  try {
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(JSON.stringify({ quickAskShortcut: value }), "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, file);
    await chmod(file, 0o600);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

export function validateQuickAskPrompt(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const prompt = value.trim();
  if (
    !prompt
    || prompt.length > QUICK_ASK_PROMPT_MAX_CHARS
    || new TextEncoder().encode(prompt).byteLength > QUICK_ASK_PROMPT_MAX_BYTES
  ) return null;
  return prompt;
}

/** Holds a quick ask until New thread takes it, however long that takes (a sign-in, for example). */
export function createQuickAskInbox() {
  let pending: string | null = null;
  return {
    /** Keeps the text unless an earlier quick ask is still waiting for the page; false refuses it. */
    put(text: string): boolean {
      if (pending !== null) return false;
      pending = text;
      return true;
    },
    /** The waiting quick ask. Reading leaves it in place: a page that never confirms loses nothing. */
    peek(): string | null {
      return pending;
    },
    /** New thread holds `text` now, so the app lets it go; false when it is not the one waiting. */
    confirm(text: string): boolean {
      if (pending === null || pending !== text) return false;
      pending = null;
      return true;
    },
  };
}

/** True when the main window shows New thread, whatever its query string. */
export function showsNewThread(pageUrl: string, newThread: URL): boolean {
  const page = URL.parse(pageUrl);
  return page?.origin === newThread.origin && page.pathname === newThread.pathname;
}

export function registerQuickAskShortcut(
  shortcut: QuickAskShortcut,
  register: (accelerator: string) => boolean,
): boolean {
  return shortcut === "off" || register(shortcut);
}

export function changeQuickAskShortcut(
  previous: QuickAskShortcut,
  requested: QuickAskShortcut,
  register: (accelerator: string) => boolean,
  unregister: (accelerator: string) => void,
): { accepted: boolean; shortcut: QuickAskShortcut } {
  if (requested === previous) return { accepted: true, shortcut: previous };
  if (requested === "off") {
    if (previous !== "off") unregister(previous);
    return { accepted: true, shortcut: "off" };
  }
  if (!register(requested)) return { accepted: false, shortcut: previous };
  if (previous !== "off") unregister(previous);
  return { accepted: true, shortcut: requested };
}

export function shouldDestroyQuickAskWindow(keepRunning: boolean, isQuitting: boolean): boolean {
  return !keepRunning || isQuitting;
}

export function quickAskRegistrationFailure(shortcut: QuickAskShortcut, platform: NodeJS.Platform) {
  const label = quickAskShortcutChoices(platform).find((choice) => choice.value === shortcut)?.label ?? shortcut;
  return {
    title: "Quick ask shortcut unavailable",
    message: `${label} is already in use. Change or turn off the shortcut in File > Quick ask shortcut.`,
  };
}

export function trustedQuickAskSender(input: {
  senderIsQuickAsk: boolean;
  frameIsMainFrame: boolean;
  frameUrl: string;
  expectedUrl: string;
}): boolean {
  return input.senderIsQuickAsk && input.frameIsMainFrame && input.frameUrl === input.expectedUrl;
}
