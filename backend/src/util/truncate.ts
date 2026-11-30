/** `end` moved back one unit when it would split a surrogate pair, so no
 *  stored or streamed string is ever ill-formed. Never moves past the text. */
export function codePointCut(text: string, end: number): number {
  if (end >= text.length) return text.length;
  const unit = text.charCodeAt(end - 1);
  return unit >= 0xd800 && unit <= 0xdbff ? end - 1 : end;
}

/** Truncate to `max` UTF-16 units without splitting a code point. Callers own
 *  any whitespace trimming, collapsing, or other pre-processing they need;
 *  `trimEnd: false` keeps a space that lands right before the ellipsis. */
export function truncate(text: string, max: number, { trimEnd = true }: { trimEnd?: boolean } = {}): string {
  if (text.length <= max) return text;
  const head = text.slice(0, codePointCut(text, Math.max(0, max - 1)));
  return `${trimEnd ? head.trimEnd() : head}…`;
}
