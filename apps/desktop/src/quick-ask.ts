import { randomUUID } from "node:crypto";
import { rmSync, truncateSync } from "node:fs";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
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
export type QuickAskSubmitResult =
  | "accepted" | "busy" | "too-long" | "signed-out" | "changed" | "unchecked" | "failed" | "refused";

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

/**
 * Replaces `file` in one step, readable only by this user: a crash leaves the old file or the new one. The
 * rename is the last step, so a write that reports failure never leaves the new contents in place.
 */
async function writePrivateFile(file: string, contents: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${dirname(file)}/.${basename(file)}.${process.pid}.${randomUUID()}`;
  try {
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(contents, "utf8");
      await handle.chmod(0o600);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

export async function writeQuickAskShortcut(file: string, value: QuickAskShortcut): Promise<void> {
  if (!isQuickAskShortcut(value)) throw new Error("Invalid quick ask shortcut.");
  await writePrivateFile(file, JSON.stringify({ quickAskShortcut: value }));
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

/** The account and the workspace a quick ask was typed in. */
export type QuickAskIdentity = { account: string; workspace: string };

function quickAskIdentity(account: unknown, workspace: unknown): QuickAskIdentity | null {
  return typeof account === "string" && account && typeof workspace === "string" && workspace
    ? { account, workspace }
    : null;
}

const sameIdentity = (one: QuickAskIdentity, other: QuickAskIdentity): boolean =>
  one.account === other.account && one.workspace === other.workspace;

/** The account and workspace the plane says these cookies are signed in to; null when signed out or no workspace is open. */
export async function readQuickAskIdentity(
  plane: URL,
  cookiesFor: (url: string) => Promise<readonly { name: string; value: string }[]>,
  request: (url: URL, init: RequestInit) => Promise<Response> = fetch,
): Promise<QuickAskIdentity | null> {
  const url = new URL("/api/auth/get-session", plane);
  const cookie = (await cookiesFor(url.href)).map(({ name, value }) => `${name}=${value}`).join("; ");
  // The quick ask window waits for this answer: a plane that never answers gets "try again", not a hang.
  const response = await request(url, { headers: { cookie }, signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`Session check answered HTTP ${response.status}.`);
  const body = (await response.json()) as { user?: { id?: unknown }; session?: { activeOrganizationId?: unknown } } | null;
  return quickAskIdentity(body?.user?.id, body?.session?.activeOrganizationId);
}

/**
 * `lookup`'s answer, or a throw when the main window started loading another page meanwhile: a workspace
 * switch reloads it, so an answer read across a page load may belong to either workspace. `page` counts the
 * main window's page loads, and answers null while one is under way and the screen may still show the last.
 */
export async function withoutPageLoad<T>(lookup: () => Promise<T>, page: () => number | null): Promise<T> {
  const before = page();
  if (before === null) throw new Error("The main window is loading a page.");
  const answer = await lookup();
  if (page() !== before) throw new Error("The main window loaded another page during the workspace check.");
  return answer;
}

/** What a workspace check found: the account and workspace (null when signed out), or why it failed. */
type WorkspaceCheck = { identity: QuickAskIdentity | null } | { failed: unknown };

/** Where the main window is: `shown` is the account and workspace the member sees (refused while a page
 *  loads), `signedIn` the one the page asking for a quick ask is signed in to. */
export type QuickAskWorkspaces = {
  shown: () => Promise<QuickAskIdentity | null>;
  signedIn: () => Promise<QuickAskIdentity | null>;
};

/**
 * Holds one quick ask until a New thread in the account and workspace it was typed in takes it, however
 * long that takes. It is saved in `file` before it is accepted, so quitting first keeps it for the next launch.
 */
export async function createQuickAskInbox(file: string, workspaces: QuickAskWorkspaces) {
  /** `drop` deletes this quick ask only while it is still the one waiting. */
  type Waiting = { identity: QuickAskIdentity; text: string; drop: () => boolean };
  let pending: Waiting | null = null;
  let saving = false;
  // The saved quick ask could not be read: it is read again before anything may replace it.
  let unread = false;
  let reading: Promise<void> | undefined;
  // Where the main window was when quick ask last opened, and where the text in quick ask was started.
  let shownWhenOpened: Promise<WorkspaceCheck> | undefined;
  let draftStartedIn: Promise<WorkspaceCheck> | undefined;
  const waitingFor = (typedIn: QuickAskIdentity, text: string): Waiting => {
    const waiting: Waiting = { identity: typedIn, text, drop: () => pending === waiting && forget() };
    return waiting;
  };
  const check = async (): Promise<WorkspaceCheck> => {
    try {
      return { identity: await workspaces.shown() };
    } catch (failed) {
      return { failed };
    }
  };
  const read = async (): Promise<void> => {
    let saved: { identity?: { account?: unknown; workspace?: unknown }; text?: unknown } | null;
    try {
      saved = JSON.parse(await readFile(file, "utf8"));
    } catch (error) {
      // Nothing saved, or nothing that parses: no quick ask waits. Any other failure keeps the file to read later.
      unread = !(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT";
      if (unread) throw error;
      return;
    }
    unread = false;
    const typedIn = quickAskIdentity(saved?.identity?.account, saved?.identity?.workspace);
    const text = validateQuickAskPrompt(saved?.text);
    if (typedIn && text !== null && text === saved?.text) pending = waitingFor(typedIn, text);
  };
  // One read at a time: a late second read must not bring back a quick ask New thread has taken since.
  const restore = async (): Promise<void> => {
    const current = (reading ??= read());
    try {
      await current;
    } finally {
      if (reading === current) reading = undefined;
    }
  };
  /** Lets the waiting quick ask go, from disk too, so no later launch offers it again. */
  const forget = (): boolean => {
    pending = null;
    try {
      rmSync(file, { force: true });
    } catch {
      try {
        // A file that cannot be removed is emptied instead: it reads back as nothing waiting.
        truncateSync(file);
      } catch (error) {
        console.error("quick ask could not be removed from disk:", error);
      }
    }
    return true;
  };
  await restore().catch((error: unknown) => console.error("quick ask could not be read back:", error));
  return {
    /** Quick ask is opening: a draft started now belongs to the account and workspace the main window shows. */
    opened(): void {
      shownWhenOpened = check();
    },
    /** The member started typing into an empty quick ask. */
    draftStarted(): void {
      draftStartedIn = shownWhenOpened;
    },
    /**
     * Keeps `text` for the account and workspace the main window shows, on disk before it answers "accepted".
     * Text started while another account or workspace was open answers "changed", text whose workspace could
     * not be checked answers "unchecked", and either way only the next Enter sends it to the one open now. An
     * earlier quick ask still waiting is never overwritten. Throws, keeping nothing, when the workspace shown
     * now cannot be checked or the text cannot be saved.
     */
    async put(text: string): Promise<"accepted" | "busy" | "signed-out" | "changed" | "unchecked"> {
      if (pending !== null || saving) return "busy";
      saving = true;
      try {
        if (unread) await restore();
        if (pending !== null) return "busy";
        const started = await (draftStartedIn ?? shownWhenOpened);
        const shown = await workspaces.shown();
        if (!shown) return "signed-out";
        if (started && "failed" in started) {
          draftStartedIn = Promise.resolve({ identity: shown });
          return "unchecked";
        }
        if (started?.identity && !sameIdentity(started.identity, shown)) {
          draftStartedIn = Promise.resolve({ identity: shown });
          return "changed";
        }
        await writePrivateFile(file, JSON.stringify({ identity: shown, text }));
        pending = waitingFor(shown, text);
        return "accepted";
      } finally {
        saving = false;
      }
    },
    /**
     * The waiting quick ask, only while the main window shows the account and workspace it was typed in.
     * Reading leaves it in place: a page that never confirms loses nothing. Anywhere else it stays waiting,
     * and `elsewhere` hears its text so the member can be told, with the `drop` that can delete it.
     */
    async peek(elsewhere: (text: string, drop: () => boolean) => void): Promise<string | null> {
      if (unread) await restore();
      const waiting = pending;
      if (waiting === null) return null;
      const current = await workspaces.signedIn();
      // Taken or deleted while the workspace was checked, or nobody is signed in.
      if (pending !== waiting || current === null) return null;
      if (sameIdentity(current, waiting.identity)) return waiting.text;
      elsewhere(waiting.text, waiting.drop);
      return null;
    },
    /** New thread holds `text` now: the app lets it go; false when it is not the one waiting. */
    confirm(text: string): boolean {
      return pending !== null && pending.text === text && forget();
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
