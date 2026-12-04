export type ShortcutPlatform = "mac" | "other";

export interface KeyboardShortcut {
  readonly id: string;
  readonly group: string;
  readonly description: string;
  readonly key: string;
  readonly usesCommandModifier: boolean;
  readonly caseInsensitive?: boolean;
  readonly noOtherModifiers?: boolean;
  readonly noShift?: boolean;
}

export const KEYBOARD_SHORTCUTS = [
  {
    id: "show-keyboard-shortcuts",
    group: "General",
    description: "Show keyboard shortcuts",
    key: "?",
    usesCommandModifier: false,
    noOtherModifiers: true,
  },
  {
    id: "send-message",
    group: "General",
    description: "Send a message",
    key: "Enter",
    usesCommandModifier: false,
    noShift: true,
  },
  {
    id: "search",
    group: "Navigation",
    description: "Search threads and pages",
    key: "k",
    usesCommandModifier: true,
    caseInsensitive: true,
  },
  {
    id: "toggle-sidebar",
    group: "Navigation",
    description: "Show or hide the sidebar",
    key: "b",
    usesCommandModifier: true,
  },
  {
    id: "switch-run-location",
    group: "Navigation",
    description: "Switch run location in the desktop app",
    key: "'",
    usesCommandModifier: true,
  },
  {
    id: "approve-request",
    group: "Approvals",
    description: "Approve the focused approval",
    key: "Enter",
    usesCommandModifier: true,
  },
  {
    id: "reject-request",
    group: "Approvals",
    description: "Reject the focused approval",
    key: "Escape",
    usesCommandModifier: false,
  },
  {
    id: "save-review-comment",
    group: "Review",
    description: "Save a review comment",
    key: "Enter",
    usesCommandModifier: true,
  },
  {
    id: "cancel-review-comment",
    group: "Review",
    description: "Cancel a review comment",
    key: "Escape",
    usesCommandModifier: false,
  },
  {
    id: "choose-question-option",
    group: "Questions",
    description: "Choose a single-choice answer",
    key: "1-9",
    usesCommandModifier: false,
    noOtherModifiers: true,
  },
  {
    id: "restore-conversation",
    group: "Threads",
    description: "Bring back the conversation from an expanded panel",
    key: "Escape",
    usesCommandModifier: false,
  },
] as const satisfies readonly KeyboardShortcut[];

export type ShortcutId = (typeof KEYBOARD_SHORTCUTS)[number]["id"];
export type ShortcutGroup = (typeof KEYBOARD_SHORTCUTS)[number]["group"];
export type ShortcutEntry = KeyboardShortcut & { readonly id: ShortcutId };

const SHORTCUTS_BY_ID = Object.fromEntries(
  KEYBOARD_SHORTCUTS.map((shortcut) => [shortcut.id, shortcut]),
) as Record<ShortcutId, ShortcutEntry>;

export function keyboardShortcut(id: ShortcutId): ShortcutEntry {
  return SHORTCUTS_BY_ID[id];
}

type ShortcutEvent = {
  readonly key?: unknown;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey?: boolean;
  readonly shiftKey?: boolean;
};

export function matchesShortcut(
  shortcutOrId: ShortcutId | ShortcutEntry,
  event: ShortcutEvent,
): boolean {
  if (typeof event.key !== "string") return false;
  const shortcut = typeof shortcutOrId === "string" ? keyboardShortcut(shortcutOrId) : shortcutOrId;
  const keyMatches =
    shortcut.id === "choose-question-option"
      ? /^[1-9]$/.test(event.key)
      : shortcut.caseInsensitive
        ? event.key.toLowerCase() === shortcut.key.toLowerCase()
        : event.key === shortcut.key;
  if (!keyMatches) return false;
  if (shortcut.usesCommandModifier && !event.metaKey && !event.ctrlKey) return false;
  if (shortcut.noOtherModifiers && (event.metaKey || event.ctrlKey || event.altKey)) return false;
  if (shortcut.noShift && event.shiftKey) return false;
  return true;
}

export function shortcutKeys(shortcut: KeyboardShortcut, platform: ShortcutPlatform): string[] {
  const keys = shortcut.usesCommandModifier ? [platform === "mac" ? "⌘" : "Ctrl"] : [];
  const key = shortcut.key.length === 1 ? shortcut.key.toUpperCase() : shortcut.key;
  return [...keys, key];
}

export function shortcutPlatform(platform?: string): ShortcutPlatform {
  return platform === undefined || /Mac|iPhone|iPad|iPod/.test(platform) ? "mac" : "other";
}

export function isTypingTarget(target: EventTarget | null): boolean {
  if (typeof Element === "undefined" || !(target instanceof Element)) return false;
  return (
    target.closest(
      "input, textarea, select, [contenteditable]:not([contenteditable='false']), [role='textbox'], [role='combobox']",
    ) !== null
  );
}
