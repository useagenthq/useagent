import { describe, expect, onTestFinished, setSystemTime, spyOn, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  changeQuickAskShortcut,
  createQuickAskInbox,
  DEFAULT_QUICK_ASK_SHORTCUT,
  QUICK_ASK_PROMPT_MAX_CHARS,
  QUICK_ASK_PROMPT_MAX_BYTES,
  type QuickAskIdentity,
  type QuickAskWorkspaces,
  quickAskRegistrationFailure,
  quickAskShortcutChoices,
  readQuickAskIdentity,
  readQuickAskShortcut,
  registerQuickAskShortcut,
  shouldDestroyQuickAskWindow,
  showsNewThread,
  trustedQuickAskSender,
  validateQuickAskPrompt,
  withoutPageLoad,
  writeQuickAskShortcut,
} from "./quick-ask";

async function beforeDeadline<T>(promise: Promise<T>): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_resolve, reject) => setTimeout(() => reject(new Error("test deadline exceeded")), 1_000)),
  ]);
}

/** A settings folder of the test's own, removed when the test finishes, pass or fail. */
async function settingsDirectory(): Promise<string> {
  const directory = await beforeDeadline(mkdtemp(join(tmpdir(), "quick-ask-settings-")));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

const workspaceA: QuickAskIdentity = { account: "user-1", workspace: "org-a" };
const workspaceB: QuickAskIdentity = { account: "user-1", workspace: "org-b" };
const otherAccount: QuickAskIdentity = { account: "user-2", workspace: "org-a" };
const neverElsewhere = (text: string) => {
  throw new Error(`told a quick ask waits elsewhere: ${text}`);
};
/** A main window whose page is never mid-load: what the member sees is what the page is signed in to. */
const oneCheck = (lookup: () => Promise<QuickAskIdentity | null>): QuickAskWorkspaces => ({ shown: lookup, signedIn: lookup });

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

  test("keeps a quick ask through any number of reads until the page confirms it holds it", async () => {
    const shown = { identity: workspaceA };
    const inbox = await beforeDeadline(createQuickAskInbox(join(await settingsDirectory(), "quick-ask.json"), oneCheck(async () => shown.identity)));
    expect(await beforeDeadline(inbox.put("once"))).toBe("accepted");
    expect(await beforeDeadline(inbox.peek(neverElsewhere))).toBe("once");
    // A page that read it but never confirmed (it closed, or the member was typing) leaves it waiting.
    expect(await beforeDeadline(inbox.peek(neverElsewhere))).toBe("once");
    expect(inbox.confirm("once")).toBe(true);
    expect(await beforeDeadline(inbox.peek(neverElsewhere))).toBeNull();
    expect(inbox.confirm("once")).toBe(false);
  });

  test("never overwrites a prompt the page has not taken; takes the next one after", async () => {
    const shown = { identity: workspaceA };
    const inbox = await beforeDeadline(createQuickAskInbox(join(await settingsDirectory(), "quick-ask.json"), oneCheck(async () => shown.identity)));
    expect(await beforeDeadline(inbox.put("first"))).toBe("accepted");
    expect(await beforeDeadline(inbox.put("second"))).toBe("busy");
    expect(inbox.confirm("second")).toBe(false);
    expect(await beforeDeadline(inbox.peek(neverElsewhere))).toBe("first");
    expect(inbox.confirm("first")).toBe(true);
    expect(await beforeDeadline(inbox.put("second"))).toBe("accepted");
    expect(await beforeDeadline(inbox.peek(neverElsewhere))).toBe("second");
  });

  test("keeps a quick ask until New thread takes it, however long that takes", async () => {
    const shown = { identity: workspaceA };
    const inbox = await beforeDeadline(createQuickAskInbox(join(await settingsDirectory(), "quick-ask.json"), oneCheck(async () => shown.identity)));
    expect(await beforeDeadline(inbox.put("Ask this when New thread opens"))).toBe("accepted");
    setSystemTime(new Date(Date.now() + 60 * 60_000));
    try {
      expect(await beforeDeadline(inbox.put("A second ask"))).toBe("busy");
      expect(await beforeDeadline(inbox.peek(neverElsewhere))).toBe("Ask this when New thread opens");
      expect(inbox.confirm("Ask this when New thread opens")).toBe(true);
    } finally {
      setSystemTime();
    }
  });
});

describe("quick ask workspace", () => {
  test("hands a quick ask only to New thread in the account and workspace it was typed in", async () => {
    const shown: { identity: QuickAskIdentity | null } = { identity: workspaceA };
    const inbox = await beforeDeadline(createQuickAskInbox(join(await settingsDirectory(), "quick-ask.json"), oneCheck(async () => shown.identity)));
    const told: string[] = [];
    const tell = (text: string) => { told.push(text); };
    // Typed while workspace A showed Settings; then the member switched to workspace B and opened New thread.
    await beforeDeadline(inbox.put("Confidential plan for A"));
    shown.identity = workspaceB;
    expect(await beforeDeadline(inbox.peek(tell))).toBeNull();
    expect(told).toEqual(["Confidential plan for A"]);
    // Another account in the same workspace gets nothing either, and nobody signed in hears nothing.
    shown.identity = otherAccount;
    expect(await beforeDeadline(inbox.peek(tell))).toBeNull();
    shown.identity = null;
    expect(await beforeDeadline(inbox.peek(tell))).toBeNull();
    expect(told).toEqual(["Confidential plan for A", "Confidential plan for A"]);
    // It keeps waiting for A: a quick ask from B does not take its place, and A's New thread gets it.
    shown.identity = workspaceB;
    expect(await beforeDeadline(inbox.put("Ask for B"))).toBe("busy");
    shown.identity = workspaceA;
    expect(await beforeDeadline(inbox.peek(tell))).toBe("Confidential plan for A");
    expect(told).toHaveLength(2);
  });

  test("text typed while one workspace was open is never kept for another, even when the switch lands during the check", async () => {
    const directory = await settingsDirectory();
    const shown: { identity: QuickAskIdentity | null } = { identity: workspaceA };
    const inbox = await beforeDeadline(createQuickAskInbox(join(directory, "quick-ask.json"), oneCheck(async () => shown.identity)));
    // Quick ask opens over workspace A and the member types; after Enter the window is switched to B
    // before the check reads which workspace it shows.
    inbox.opened();
    inbox.draftStarted();
    shown.identity = workspaceB;
    expect(await beforeDeadline(inbox.put("Plan for A"))).toBe("changed");
    expect(await beforeDeadline(readdir(directory))).toEqual([]);
    expect(await beforeDeadline(inbox.peek(neverElsewhere))).toBeNull();
    // Told so, a second Enter sends it to the workspace open now.
    expect(await beforeDeadline(inbox.put("Plan for A"))).toBe("accepted");
    expect(await beforeDeadline(inbox.peek(neverElsewhere))).toBe("Plan for A");
  });

  test("a draft left in quick ask across a switch needs a second Enter to go to the workspace open now", async () => {
    const shown: { identity: QuickAskIdentity | null } = { identity: workspaceA };
    const inbox = await beforeDeadline(createQuickAskInbox(join(await settingsDirectory(), "quick-ask.json"), oneCheck(async () => shown.identity)));
    inbox.opened();
    inbox.draftStarted();
    // Closed unsent; the member switches to B and opens quick ask again with the same text still in it.
    shown.identity = workspaceB;
    inbox.opened();
    expect(await beforeDeadline(inbox.put("Draft typed in A"))).toBe("changed");
    expect(await beforeDeadline(inbox.put("Draft typed in A"))).toBe("accepted");
    expect(inbox.confirm("Draft typed in A")).toBe(true);
    // A new draft typed while B is open goes to B at the first Enter.
    inbox.opened();
    inbox.draftStarted();
    expect(await beforeDeadline(inbox.put("Draft typed in B"))).toBe("accepted");
  });

  test("a draft started while signed out goes to the workspace signed in to when Enter is pressed", async () => {
    const shown: { identity: QuickAskIdentity | null } = { identity: null };
    const inbox = await beforeDeadline(createQuickAskInbox(join(await settingsDirectory(), "quick-ask.json"), oneCheck(async () => shown.identity)));
    inbox.opened();
    inbox.draftStarted();
    expect(await beforeDeadline(inbox.put("Ask once I sign in"))).toBe("signed-out");
    shown.identity = workspaceA;
    inbox.opened();
    expect(await beforeDeadline(inbox.put("Ask once I sign in"))).toBe("accepted");
  });

  test("text whose workspace could not be checked when it was started goes nowhere without a second Enter", async () => {
    const directory = await settingsDirectory();
    const offline = async (): Promise<QuickAskIdentity | null> => { throw new Error("plane unreachable"); };
    let shown = offline;
    const inbox = await beforeDeadline(createQuickAskInbox(join(directory, "quick-ask.json"), oneCheck(() => shown())));
    inbox.opened();
    inbox.draftStarted();
    // Enter while the plane is still out of reach: nothing is kept, and where it was typed stays unknown.
    await expect(beforeDeadline(inbox.put("Typed while offline"))).rejects.toThrow("plane unreachable");
    shown = async () => workspaceB;
    expect(await beforeDeadline(inbox.put("Typed while offline"))).toBe("unchecked");
    expect(await beforeDeadline(readdir(directory))).toEqual([]);
    // The window said so: the next Enter sends it to the workspace open now.
    expect(await beforeDeadline(inbox.put("Typed while offline"))).toBe("accepted");
    expect(await beforeDeadline(inbox.peek(neverElsewhere))).toBe("Typed while offline");
  });

  test("an opening check still on its way when the window loads another workspace counts as unchecked", async () => {
    let pageLoads = 0;
    const shown: { identity: QuickAskIdentity | null } = { identity: workspaceA };
    const opening = Promise.withResolvers<void>();
    let checks = 0;
    const identity = () => withoutPageLoad(async () => {
      checks += 1;
      if (checks === 1) await opening.promise;
      return shown.identity;
    }, () => pageLoads);
    const inbox = await beforeDeadline(createQuickAskInbox(join(await settingsDirectory(), "quick-ask.json"), oneCheck(identity)));
    inbox.opened();
    inbox.draftStarted();
    // The member switches to B, which reloads the main window, before the opening check reads the session.
    shown.identity = workspaceB;
    pageLoads += 1;
    opening.resolve();
    expect(await beforeDeadline(inbox.put("Typed while A was open"))).toBe("unchecked");
    expect(await beforeDeadline(inbox.put("Typed while A was open"))).toBe("accepted");
  });

  test("a workspace answer read while the main window loaded another page is not trusted", async () => {
    let pageLoads = 0;
    let loading = false;
    const page = () => (loading ? null : pageLoads);
    expect(await beforeDeadline(withoutPageLoad(async () => workspaceA, page))).toEqual(workspaceA);
    await expect(beforeDeadline(withoutPageLoad(async () => {
      pageLoads += 1;
      return workspaceB;
    }, page))).rejects.toThrow("loaded another page");
    // Started while a page is still loading, or still loading when the answer comes: the screen may show either.
    loading = true;
    await expect(beforeDeadline(withoutPageLoad(async () => workspaceB, page))).rejects.toThrow("is loading a page");
    loading = false;
    await expect(beforeDeadline(withoutPageLoad(async () => {
      loading = true;
      return workspaceB;
    }, page))).rejects.toThrow("loaded another page");
  });

  test("text typed while a switch is still loading is unchecked, yet New thread loading in its workspace still takes it", async () => {
    let pageLoads = 1;
    let loading = true;
    const shown: { identity: QuickAskIdentity | null } = { identity: workspaceB };
    const lookup = async () => shown.identity;
    const inbox = await beforeDeadline(createQuickAskInbox(join(await settingsDirectory(), "quick-ask.json"), {
      shown: () => withoutPageLoad(lookup, () => (loading ? null : pageLoads)),
      signedIn: () => withoutPageLoad(lookup, () => pageLoads),
    }));
    // The member switched A to B: the session already says B while A's page may still be on screen.
    inbox.opened();
    inbox.draftStarted();
    await expect(beforeDeadline(inbox.put("Typed while A was still showing"))).rejects.toThrow("is loading a page");
    loading = false;
    expect(await beforeDeadline(inbox.put("Typed while A was still showing"))).toBe("unchecked");
    expect(await beforeDeadline(inbox.put("Typed while A was still showing"))).toBe("accepted");
    // New thread asks for it while its own page is still loading in B: that page is signed in to B.
    pageLoads += 1;
    loading = true;
    expect(await beforeDeadline(inbox.peek(neverElsewhere))).toBe("Typed while A was still showing");
  });

  test("deleting from a notice removes only the quick ask it was about, while it still waits", async () => {
    const directory = await settingsDirectory();
    const shown: { identity: QuickAskIdentity | null } = { identity: workspaceA };
    const inbox = await beforeDeadline(createQuickAskInbox(join(directory, "quick-ask.json"), oneCheck(async () => shown.identity)));
    const drops: Array<() => boolean> = [];
    const tell = (_text: string, drop: () => boolean) => { drops.push(drop); };
    await beforeDeadline(inbox.put("Same words"));
    shown.identity = workspaceB;
    expect(await beforeDeadline(inbox.peek(tell))).toBeNull();
    expect(await beforeDeadline(inbox.peek(tell))).toBeNull();
    // One waiting quick ask, one notice: both New threads elsewhere name the same one.
    expect(drops[1]).toBe(drops[0]);
    // Before the member answers that notice, A's New thread takes it and the same words are sent again in A.
    shown.identity = workspaceA;
    expect(await beforeDeadline(inbox.peek(neverElsewhere))).toBe("Same words");
    expect(inbox.confirm("Same words")).toBe(true);
    expect(await beforeDeadline(inbox.put("Same words"))).toBe("accepted");
    expect(drops[0]?.()).toBe(false);
    expect(await beforeDeadline(inbox.peek(neverElsewhere))).toBe("Same words");
    // The newer quick ask gets a notice of its own; answered while it still waits, it is deleted, from disk too.
    shown.identity = workspaceB;
    expect(await beforeDeadline(inbox.peek(tell))).toBeNull();
    expect(drops[2]).not.toBe(drops[0]);
    expect(drops[2]?.()).toBe(true);
    expect(await beforeDeadline(readdir(directory))).toEqual([]);
    shown.identity = workspaceA;
    expect(await beforeDeadline(inbox.peek(neverElsewhere))).toBeNull();
  });

  test("keeps nothing while signed out or when the workspace cannot be checked", async () => {
    const directory = await settingsDirectory();
    let shown: () => Promise<QuickAskIdentity | null> = async () => null;
    const inbox = await beforeDeadline(createQuickAskInbox(join(directory, "quick-ask.json"), oneCheck(() => shown())));
    expect(await beforeDeadline(inbox.put("Ask while signed out"))).toBe("signed-out");
    shown = async () => { throw new Error("plane unreachable"); };
    await expect(beforeDeadline(inbox.put("Ask while offline"))).rejects.toThrow("plane unreachable");
    expect(await beforeDeadline(readdir(directory))).toEqual([]);
    shown = async () => workspaceA;
    expect(await beforeDeadline(inbox.peek(neverElsewhere))).toBeNull();
    expect(await beforeDeadline(inbox.put("Ask once signed in"))).toBe("accepted");
  });

  test("reads the account and workspace from the plane's session answer for the window's cookies", async () => {
    const plane = new URL("https://useagent.example");
    const requests: Array<{ url: string; cookie: string | null }> = [];
    let answer = new Response(JSON.stringify({
      session: { userId: "user-1", activeOrganizationId: "org-a" },
      user: { id: "user-1", email: "member@useagent.example" },
    }));
    const request = async (url: URL, init: RequestInit) => {
      requests.push({ url: url.href, cookie: new Headers(init.headers).get("cookie") });
      return answer;
    };
    const cookiesFor = async (url: string) => {
      expect(url).toBe("https://useagent.example/api/auth/get-session");
      return [{ name: "__Secure-better-auth.session_token", value: "token.signature" }, { name: "theme", value: "dark" }];
    };
    expect(await beforeDeadline(readQuickAskIdentity(plane, cookiesFor, request))).toEqual({ account: "user-1", workspace: "org-a" });
    expect(requests).toEqual([{
      url: "https://useagent.example/api/auth/get-session",
      cookie: "__Secure-better-auth.session_token=token.signature; theme=dark",
    }]);
    // Signed out, or signed in with no workspace open: there is no workspace to keep a quick ask for.
    answer = new Response("null");
    expect(await beforeDeadline(readQuickAskIdentity(plane, cookiesFor, request))).toBeNull();
    answer = new Response(JSON.stringify({ session: { activeOrganizationId: null }, user: { id: "user-1" } }));
    expect(await beforeDeadline(readQuickAskIdentity(plane, cookiesFor, request))).toBeNull();
    // A failed answer is not "signed out": the window says to try again.
    answer = new Response("unavailable", { status: 503 });
    await expect(beforeDeadline(readQuickAskIdentity(plane, cookiesFor, request))).rejects.toThrow("HTTP 503");
  });
});

describe("quick ask across a restart", () => {
  test("a quick ask accepted before quitting waits after the next launch, for its own workspace only", async () => {
    const file = join(await settingsDirectory(), "quick-ask.json");
    const shown: { identity: QuickAskIdentity | null } = { identity: workspaceA };
    const told: string[] = [];
    const tell = (text: string) => { told.push(text); };
    const first = await beforeDeadline(createQuickAskInbox(file, oneCheck(async () => shown.identity)));
    await beforeDeadline(first.put("Ask after the restart"));
    // The app quits before New thread opens; the next launch reads what the first one saved.
    const relaunched = await beforeDeadline(createQuickAskInbox(file, oneCheck(async () => shown.identity)));
    expect(await beforeDeadline(relaunched.peek(tell))).toBe("Ask after the restart");
    expect(await beforeDeadline(relaunched.put("A newer ask"))).toBe("busy");
    shown.identity = workspaceB;
    expect(await beforeDeadline(relaunched.peek(tell))).toBeNull();
    shown.identity = otherAccount;
    expect(await beforeDeadline(relaunched.peek(tell))).toBeNull();
    expect(told).toEqual(["Ask after the restart", "Ask after the restart"]);
    expect((await beforeDeadline(stat(file))).mode & 0o777).toBe(0o600);
  });

  test("New thread taking a quick ask clears it from disk, so no later launch starts it again", async () => {
    const directory = await settingsDirectory();
    const file = join(directory, "quick-ask.json");
    const shown = { identity: workspaceA };
    const first = await beforeDeadline(createQuickAskInbox(file, oneCheck(async () => shown.identity)));
    await beforeDeadline(first.put("Start this once"));
    const relaunched = await beforeDeadline(createQuickAskInbox(file, oneCheck(async () => shown.identity)));
    expect(await beforeDeadline(relaunched.peek(neverElsewhere))).toBe("Start this once");
    expect(relaunched.confirm("Start this once")).toBe(true);
    expect(await beforeDeadline(readdir(directory))).toEqual([]);
    const later = await beforeDeadline(createQuickAskInbox(file, oneCheck(async () => shown.identity)));
    expect(await beforeDeadline(later.peek(neverElsewhere))).toBeNull();
    expect(await beforeDeadline(later.put("The next ask"))).toBe("accepted");
  });

  test("answers accepted only once the quick ask is saved", async () => {
    const directory = await settingsDirectory();
    const file = join(directory, "quick-ask.json");
    const shown = { identity: workspaceA };
    const inbox = await beforeDeadline(createQuickAskInbox(file, oneCheck(async () => shown.identity)));
    // A folder where the file goes: the save fails, so the window hears it was not kept.
    await beforeDeadline(mkdir(file));
    await expect(beforeDeadline(inbox.put("Cannot be saved"))).rejects.toThrow();
    expect(await beforeDeadline(inbox.peek(neverElsewhere))).toBeNull();
    expect(await beforeDeadline(readdir(directory))).toEqual(["quick-ask.json"]);
    await beforeDeadline(rm(file, { recursive: true }));
    expect(await beforeDeadline(inbox.put("Saved this time"))).toBe("accepted");
  });

  test("a quick ask that cannot be removed from disk is emptied, so no later launch starts it again", async () => {
    const directory = await settingsDirectory();
    const file = join(directory, "quick-ask.json");
    const inbox = await beforeDeadline(createQuickAskInbox(file, oneCheck(async () => workspaceA)));
    await beforeDeadline(inbox.put("Start this once"));
    // The folder no longer lets files be removed; the file itself can still be written.
    await beforeDeadline(chmod(directory, 0o500));
    try {
      expect(inbox.confirm("Start this once")).toBe(true);
    } finally {
      await beforeDeadline(chmod(directory, 0o700));
    }
    expect(await beforeDeadline(readFile(file, "utf8"))).toBe("");
    const later = await beforeDeadline(createQuickAskInbox(file, oneCheck(async () => workspaceA)));
    expect(await beforeDeadline(later.peek(neverElsewhere))).toBeNull();
  });

  test("a saved quick ask that cannot be read at launch is never replaced, and waits once it can be read", async () => {
    const file = join(await settingsDirectory(), "quick-ask.json");
    const first = await beforeDeadline(createQuickAskInbox(file, oneCheck(async () => workspaceA)));
    await beforeDeadline(first.put("Saved before the restart"));
    const logged = spyOn(console, "error").mockImplementation(() => undefined);
    await beforeDeadline(chmod(file, 0o000));
    let relaunched: Awaited<ReturnType<typeof createQuickAskInbox>>;
    try {
      relaunched = await beforeDeadline(createQuickAskInbox(file, oneCheck(async () => workspaceA)));
      expect(logged).toHaveBeenCalledTimes(1);
      await expect(beforeDeadline(relaunched.put("A newer ask"))).rejects.toThrow();
      await expect(beforeDeadline(relaunched.peek(neverElsewhere))).rejects.toThrow();
    } finally {
      await beforeDeadline(chmod(file, 0o600));
      logged.mockRestore();
    }
    expect(JSON.parse(await beforeDeadline(readFile(file, "utf8")))).toEqual({
      identity: workspaceA,
      text: "Saved before the restart",
    });
    expect(await beforeDeadline(relaunched.put("A newer ask"))).toBe("busy");
    expect(await beforeDeadline(relaunched.peek(neverElsewhere))).toBe("Saved before the restart");
  });

  test("New thread and quick ask reading a recovered file at once read it once, so a taken ask stays taken", async () => {
    const file = join(await settingsDirectory(), "quick-ask.json");
    const first = await beforeDeadline(createQuickAskInbox(file, oneCheck(async () => workspaceA)));
    await beforeDeadline(first.put("Start this once"));
    const logged = spyOn(console, "error").mockImplementation(() => undefined);
    await beforeDeadline(chmod(file, 0o000));
    let relaunched: Awaited<ReturnType<typeof createQuickAskInbox>>;
    try {
      relaunched = await beforeDeadline(createQuickAskInbox(file, oneCheck(async () => workspaceA)));
    } finally {
      await beforeDeadline(chmod(file, 0o600));
      logged.mockRestore();
    }
    const parsed = spyOn(JSON, "parse");
    let answers: [string | null, string];
    try {
      answers = await beforeDeadline(Promise.all([relaunched.peek(neverElsewhere), relaunched.put("A newer ask")]));
      expect(parsed).toHaveBeenCalledTimes(1);
    } finally {
      parsed.mockRestore();
    }
    expect(answers).toEqual(["Start this once", "busy"]);
    expect(relaunched.confirm("Start this once")).toBe(true);
    expect(await beforeDeadline(relaunched.peek(neverElsewhere))).toBeNull();
    expect(await beforeDeadline(relaunched.put("A newer ask"))).toBe("accepted");
  });

  test("a launch ignores saved contents it cannot parse back", async () => {
    const file = join(await settingsDirectory(), "quick-ask.json");
    for (const contents of [
      "not json",
      "null",
      JSON.stringify({ text: "No workspace recorded" }),
      JSON.stringify({ identity: { account: "user-1", workspace: "" }, text: "Empty workspace" }),
      JSON.stringify({ identity: workspaceA, text: "   " }),
      JSON.stringify({ identity: workspaceA, text: "x".repeat(QUICK_ASK_PROMPT_MAX_CHARS + 1) }),
    ]) {
      await beforeDeadline(writeFile(file, contents));
      const inbox = await beforeDeadline(createQuickAskInbox(file, oneCheck(async () => workspaceA)));
      expect(await beforeDeadline(inbox.peek(neverElsewhere))).toBeNull();
    }
  });
});

describe("quick ask handover", () => {
  const newThread = new URL("/agent/new", "https://useagent.example");

  test("tells New thread apart from any other page or origin", () => {
    expect(showsNewThread("https://useagent.example/agent/new", newThread)).toBe(true);
    expect(showsNewThread("https://useagent.example/agent/new?fork=thread-1", newThread)).toBe(true);
    expect(showsNewThread("https://useagent.example/session/run-1", newThread)).toBe(false);
    expect(showsNewThread("https://useagent.example/login", newThread)).toBe(false);
    expect(showsNewThread("https://other.example/agent/new", newThread)).toBe(false);
    expect(showsNewThread("", newThread)).toBe(false);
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
