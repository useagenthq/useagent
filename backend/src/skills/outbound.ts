import { extractResourceReferences } from "../resources/resolver-registry";

export type OutboundSendKind = "url" | "command" | "webhook";

export interface OutboundSend {
  /** 1-based line number in SKILL.md. */
  line: number;
  kind: OutboundSendKind;
  /** Lowercased hostname of the line's first HTTP(S) URL, or null. */
  host: string | null;
}

export interface OutboundSummary {
  /** First distinct hosts named on flagged lines, sorted, at most MAX_OUTBOUND_HOSTS. */
  hosts: string[];
  /** Flagged lines in line order, at most MAX_OUTBOUND_LINES. */
  lines: OutboundSend[];
  /** More flagged lines or distinct hosts existed than are listed. */
  truncated: boolean;
}

export const MAX_OUTBOUND_LINES = 50;
export const MAX_OUTBOUND_HOSTS = 50;

const HTTP_SCHEME_RE = /^https?:\/\//iu;
// A line without this text cannot hold a reference that parseHttpReferences keeps, so the scan
// skips extraction for it. Keep it at least as loose as extractResourceReferences.
const HTTP_SCHEME_ANYWHERE_RE = /https?:\/\//iu;
const WEBHOOK_SUBSTRING_RE = /webhook/iu;
const WEBHOOK_WORD_RE = /\bwebhooks?\b/iu;
const NETWORK_COMMAND_RE =
  /\b(?:curl|wget|Invoke-WebRequest|Invoke-RestMethod)\b|\bfetch\s*\(|\burlopen\s*\(|\b(?:navigator\s*\.\s*)?sendBeacon\s*\(|\bXMLHttpRequest\b|\b(?:requests|httpx)\.(?:get|head|post|put|patch|delete|request)\s*\(|\baxios(?:\.(?:get|head|post|put|patch|delete|request))?\s*\(|\bhttps?\.(?:get|request)\s*\(/iu;

interface ParsedHttpReference {
  host: string;
  pathname: string;
  search: string;
}

function parseHttpReferences(line: string): ParsedHttpReference[] {
  const parsed: ParsedHttpReference[] = [];
  for (const reference of extractResourceReferences(line)) {
    if (!HTTP_SCHEME_RE.test(reference.raw)) continue;
    try {
      const url = new URL(reference.raw);
      parsed.push({ host: url.hostname.toLowerCase(), pathname: url.pathname, search: url.search });
    } catch {
      // A malformed reference is not an outbound URL.
    }
  }
  return parsed;
}

function hasWebhookIdentifier(line: string): boolean {
  if (!WEBHOOK_SUBSTRING_RE.test(line)) return false;

  for (const match of line.matchAll(/webhook/giu)) {
    const start = match.index;
    const end = start + match[0].length;
    const before = line[start - 1] ?? "";
    const after = line[end] ?? "";
    const afterPlural = line[end + 1] ?? "";
    const beforeIsIdentifier = /[\p{L}\p{N}_$]/u.test(before);
    const afterIsIdentifier = /[\p{L}\p{N}_$]/u.test(after);
    const isStandalonePlural =
      !beforeIsIdentifier && /s/iu.test(after) && !/[\p{L}\p{N}_$]/u.test(afterPlural);
    if ((beforeIsIdentifier || afterIsIdentifier) && !isStandalonePlural) return true;
  }
  return false;
}

/**
 * Flags SKILL.md lines that link or send data outside during an import scan.
 * This reads only SKILL.md text at scan time and stores nothing.
 */
export function findOutboundSends(markdown: string): OutboundSummary {
  const hosts = new Set<string>();
  const lines: OutboundSend[] = [];
  let flaggedLineCount = 0;
  let hostsTruncated = false;

  for (const [index, text] of markdown.split(/\r?\n/).entries()) {
    const references = HTTP_SCHEME_ANYWHERE_RE.test(text) ? parseHttpReferences(text) : [];
    const firstHost = references[0]?.host ?? null;
    const command = NETWORK_COMMAND_RE.test(text);
    const webhook =
      hasWebhookIdentifier(text) ||
      references.some(
        (reference) =>
          reference.host === "hooks.slack.com" ||
          reference.host.startsWith("hooks.") ||
          reference.host.includes("webhook") ||
          reference.pathname.toLowerCase().includes("webhook") ||
          reference.search.toLowerCase().includes("webhook"),
      ) ||
      (WEBHOOK_WORD_RE.test(text) && (references.length > 0 || command));
    const kind: OutboundSendKind | null = webhook
      ? "webhook"
      : command
        ? "command"
        : references.length > 0
          ? "url"
          : null;

    if (kind === null) continue;
    flaggedLineCount++;
    for (const reference of references) {
      if (hosts.has(reference.host)) continue;
      if (hosts.size < MAX_OUTBOUND_HOSTS) hosts.add(reference.host);
      else hostsTruncated = true;
    }
    if (lines.length < MAX_OUTBOUND_LINES) {
      lines.push({ line: index + 1, kind, host: firstHost });
    }
  }

  return {
    hosts: [...hosts].toSorted(),
    lines,
    truncated: flaggedLineCount > MAX_OUTBOUND_LINES || hostsTruncated,
  };
}
