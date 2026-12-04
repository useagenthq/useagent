/**
 * The bot constants of the wire contract, re-exported from `wire.ts`.
 */

// ── Bots (named presets over durable home threads) ──────────────────────────

/** Stable bot identity tones; the client owns their theme-independent palette. */
export const BOT_AVATAR_TONES = [
  "blue",
  "violet",
  "emerald",
  "amber",
  "rose",
  "cyan",
  "fuchsia",
  "slate",
  "prism",
] as const;
export type BotAvatarTone = (typeof BOT_AVATAR_TONES)[number];

export const BOT_AVATAR_ICONS = [
  "robot",
  "code",
  "research",
  "chart",
  "megaphone",
  "sales",
  "support",
  "pen",
  "compass",
] as const;
export type BotAvatarIcon = (typeof BOT_AVATAR_ICONS)[number];

/** Derived from the home thread's runs + pending approvals; never stored. */
export const BOT_STATES = ["attention", "working", "idle"] as const;
export type BotState = (typeof BOT_STATES)[number];

/**
 * The whitespace-free handle a bot is mentioned by: `@bot/<handle>`. A name with
 * spaces ("Night triage") cannot be one token, so the handle is its slug
 * (night-triage): lower case, letters and digits kept, every other run of
 * characters folded to one hyphen. Both the composer and the backend derive it
 * from the name, so a token typed anywhere resolves to the same bot.
 */
export function botHandle(name: string): string {
  return name
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "");
}
