import type { SkillImportOutbound } from "./skills-api";

const OUTBOUND_HOST_LIMIT = 3;

/** A webhook, network call, or truncated scan may send data out. */
export function sendsDataOut(outbound: SkillImportOutbound | undefined): boolean {
  return (
    outbound?.truncated === true ||
    outbound?.lines.some((line) => line.kind === "webhook" || line.kind === "command") === true
  );
}

function formatOutboundCount(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

export function formatOutbound(outbound: SkillImportOutbound | undefined): string | null {
  if (!outbound || outbound.lines.length === 0) return null;

  const counts = { webhook: 0, command: 0, url: 0 };
  for (const line of outbound.lines) {
    if (line.kind === "webhook" || line.kind === "command" || line.kind === "url") {
      counts[line.kind] += 1;
    }
  }

  const findings = [
    counts.webhook > 0
      ? formatOutboundCount(counts.webhook, "webhook", "webhooks")
      : null,
    counts.command > 0
      ? formatOutboundCount(counts.command, "network call", "network calls")
      : null,
    counts.url > 0 ? formatOutboundCount(counts.url, "link", "links") : null,
  ]
    .filter((finding): finding is string => finding !== null)
    .map((finding) => (outbound.truncated ? `at least ${finding}` : finding));
  if (findings.length === 0) return null;

  const orderedHosts: string[] = [];
  const seenHosts = new Set<string>();
  for (const host of [
    ...outbound.lines
      .filter((line) => line.kind === "webhook" || line.kind === "command")
      .map((line) => line.host),
    ...outbound.hosts,
  ]) {
    if (host !== null && !seenHosts.has(host)) {
      seenHosts.add(host);
      orderedHosts.push(host);
    }
  }
  const shownHosts = orderedHosts.slice(0, OUTBOUND_HOST_LIMIT);
  const hiddenHostCount = orderedHosts.length - shownHosts.length;
  const hosts =
    shownHosts.length > 0
      ? ` Hosts: ${shownHosts.join(", ")}${hiddenHostCount > 0 ? `, and ${outbound.truncated ? "at least " : ""}${hiddenHostCount} more` : ""}.`
      : "";

  return `Outbound: ${findings.join(", ")}.${hosts}`;
}
