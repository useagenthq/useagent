import { describe, expect, test } from "bun:test";
import {
  KEYBOARD_SHORTCUTS,
  keyboardShortcut,
  matchesShortcut,
  shortcutKeys,
  shortcutPlatform,
} from "./keyboard-shortcuts";

const press = (
  key: string,
  modifiers: Partial<{
    metaKey: boolean;
    ctrlKey: boolean;
    altKey: boolean;
    shiftKey: boolean;
  }> = {},
) => ({
  key,
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  ...modifiers,
});

describe("keyboard shortcuts", () => {
  test("every shortcut has a unique id", () => {
    const ids = KEYBOARD_SHORTCUTS.map((shortcut) => shortcut.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test("command shortcuts use the platform label", () => {
    expect(shortcutKeys(keyboardShortcut("search"), "mac")).toEqual(["⌘", "K"]);
    expect(shortcutKeys(keyboardShortcut("search"), "other")).toEqual(["Ctrl", "K"]);
    expect(shortcutKeys(keyboardShortcut("send-message"), "other")).toEqual(["Enter"]);
  });

  test("platform detection defaults to mac for server rendering, then identifies the browser", () => {
    expect(shortcutPlatform()).toBe("mac");
    expect(shortcutPlatform("MacIntel")).toBe("mac");
    expect(shortcutPlatform("iPhone")).toBe("mac");
    expect(shortcutPlatform("Win32")).toBe("other");
  });

  test("command shortcuts accept Command and Control, including the search key's existing case handling", () => {
    expect(matchesShortcut("search", press("k", { metaKey: true }))).toBe(true);
    expect(matchesShortcut("search", press("K", { ctrlKey: true, shiftKey: true }))).toBe(true);
    expect(matchesShortcut(keyboardShortcut("search"), press("k", { ctrlKey: true }))).toBe(true);
  });

  test("command shortcuts reject a bare key and a different key", () => {
    expect(matchesShortcut("search", press("k"))).toBe(false);
    expect(matchesShortcut("search", press("b", { metaKey: true }))).toBe(false);
  });

  test("a keyboard-like event without a string key never matches", () => {
    expect(
      matchesShortcut("search", {
        key: undefined,
        metaKey: false,
        ctrlKey: false,
      }),
    ).toBe(false);
  });

  test("case-sensitive shortcuts preserve their existing key behavior", () => {
    expect(matchesShortcut("toggle-sidebar", press("B", { metaKey: true, shiftKey: true }))).toBe(
      false,
    );
    expect(matchesShortcut("toggle-sidebar", press("b", { metaKey: true }))).toBe(true);
  });

  test("the question mark shortcut rejects command and alternate modifiers but allows Shift", () => {
    expect(matchesShortcut("show-keyboard-shortcuts", press("?", { metaKey: true }))).toBe(false);
    expect(matchesShortcut("show-keyboard-shortcuts", press("?", { ctrlKey: true }))).toBe(false);
    expect(matchesShortcut("show-keyboard-shortcuts", press("?", { altKey: true }))).toBe(false);
    expect(matchesShortcut("show-keyboard-shortcuts", press("?", { shiftKey: true }))).toBe(true);
  });

  test("send keeps Shift+Enter for a new line", () => {
    expect(matchesShortcut("send-message", press("Enter"))).toBe(true);
    expect(matchesShortcut("send-message", press("Enter", { ctrlKey: true }))).toBe(true);
    expect(matchesShortcut("send-message", press("Enter", { shiftKey: true }))).toBe(false);
  });

  test("single-choice number keys use the shared range matcher", () => {
    expect(matchesShortcut("choose-question-option", press("1"))).toBe(true);
    expect(matchesShortcut("choose-question-option", press("9"))).toBe(true);
    expect(matchesShortcut("choose-question-option", press("0"))).toBe(false);
    expect(matchesShortcut("choose-question-option", press("1", { ctrlKey: true }))).toBe(false);
    expect(shortcutKeys(keyboardShortcut("choose-question-option"), "other")).toEqual(["1-9"]);
  });
});
