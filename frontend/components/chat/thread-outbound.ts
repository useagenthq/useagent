// Outside domains named by the tool calls already loaded for a thread. This
// projection keeps only lowercased hostnames and call counts: URLs, command
// text, request bodies, paths, queries and userinfo never enter its result.
// Inputs are limited to URLs given to web fetch or search tools and the URL
// arguments of network commands in shell text (network-url-arguments.ts): a
// curl or wget operand or curl's --url, PowerShell's -Uri or first positional
// argument, and the first string argument of an HTTP client call in code an
// interpreter runs. Such a URL also has to sit in a command part, split at
// newlines, ;, & and | even inside quotes, whose text names a network command.
// No other option or argument is read, so credentials, headers, cookies and
// request bodies never reach the result. A fetch tool's URL with a username or
// password is left out. A command URL shows its host only when it is plain and
// plainly ended, and is otherwise left out rather than guessed at: no userinfo
// and only printable ASCII without a backslash, an ASCII host or bracketed IPv6
// literal with an optional port, then "/", "?" or "#", or, for an unquoted
// shell argument, a space, tab, newline or the end. A network command only
// mentioned, as in `echo curl https://example.com`, still counts. Text inside a
// command is read as commands or code only where a program runs it, so a
// heredoc that cat prints or a request body is not. A URL no network command is
// given, such as a heredoc or inline-script variable, a URL in a shell comment,
// and traffic made without a visible URL are not seen.
// Single-label and reserved DNS names are left out. IP literals follow the
// IANA special-purpose registries' globally reachable column: entries marked
// false, IPv4 multicast, and IPv6 outside global unicast are left out.
// More-specific reachable allocations take precedence over broad exclusions.
// IPv4-mapped IPv6 and the well-known NAT64 prefix follow the IPv4 table.

import { networkUrlArgumentStarts } from "./network-url-arguments";
import { CONTINUATION_MARK } from "./shell-words";
import { summarizeToolStep, toolStepNames } from "./tool-summary";
import { type ApiStep, asRecord, parseStepCode } from "./types";

export interface OutboundHost {
  readonly host: string;
  /** Tool calls that named this host. Repeats inside one call count once. */
  readonly count: number;
}

export interface ThreadOutbound {
  readonly hosts: readonly OutboundHost[];
  /** More distinct hosts were named than the returned list can show. */
  readonly truncated: boolean;
  /** Present when a tool call was longer than MAX_COMMAND_READ_CHARS, so only its start was read. */
  readonly partlyRead?: true;
}

/** What the outbound summary needs of a turn; the conversation's Turn satisfies it. */
export interface OutboundTurn {
  readonly steps: readonly ApiStep[];
}

export const MAX_THREAD_OUTBOUND_HOSTS = 50;

/** How much of one tool call's command the URL reader reads. The reader is linear but runs
 *  on the render thread at about 0.6 s per MB of nested input, so an 8 MB command froze the
 *  page for 5 s. A command that names a URL is far shorter than this in practice; a longer
 *  one is read up to here, and the rail says that some calls were read only in part. */
export const MAX_COMMAND_READ_CHARS = 64 * 1024;

const URL_TOOLS = new Set(["webfetch", "web_fetch", "fetch", "websearch", "web_search"]);
const NETWORK_COMMAND_RE =
  /\b(?:curl|wget|Invoke-WebRequest|Invoke-RestMethod)\b|\bfetch\s*\(|\burlopen\s*\(|\b(?:requests|httpx)\.(?:get|head|post|put|patch|delete|request)\s*\(|\baxios(?:\.(?:get|head|post|put|patch|delete|request))?\s*\(|\bhttps?\.(?:get|request)\s*\(/iu;
const COMMAND_SEGMENT_RE = /[^\n;&|]+/gu;
const URL_SCHEME_RE = /https?:\/\//giu;
const QUOTES = new Set(['"', "'", "`"]);
// A backslash-newline continuation joins two lines into one shell word. It is
// kept as a NUL, so a URL it touches holds a character no plain URL has.
const CONTINUATION_RE = /\\\r?\n/gu;
// A URL token runs to an ASCII space, tab or newline, where the shell splits
// words, or to a quote that may end its literal. Any other space, Unicode ones
// included, stays inside the token.
const URL_TOKEN_RE = /[^ \t\n"'`]*/uy;
const WORD_ENDS = new Set(["", " ", "\t", "\n"]);
// Printable ASCII except a backslash.
const PLAIN_TOKEN_RE = /^[!-[\]-~]*$/u;
const AUTHORITY_RUN_RE = /^[A-Za-z0-9.:[\]-]*/u;
// An ASCII host or a bracketed IPv6 literal, then an optional port.
const PLAIN_AUTHORITY_RE = /^(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?$/u;
// An argv element that is a URL and nothing else.
const WHOLE_URL_RE = /^https?:\/\/\S*$/iu;
const IPV4_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/u;
const IPV6_RE = /^\[[0-9a-f:.]+\]$/u;
const DNS_LABEL_RE = /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/u;

function ipv4Octets(host: string): number[] | null {
  if (!IPV4_RE.test(host)) return null;
  const octets = host.split(".").map(Number);
  return octets.every((octet) => octet <= 255) ? octets : null;
}

function isDnsName(host: string): boolean {
  const name = host.endsWith(".") ? host.slice(0, -1) : host;
  return (
    name.length > 0 &&
    name.length <= 253 &&
    name.split(".").every((label) => DNS_LABEL_RE.test(label))
  );
}

interface Ipv4CidrRule {
  readonly network: number;
  readonly prefix: number;
  readonly globallyReachable: boolean;
}

function ipv4Number(octets: readonly number[]): number {
  return (((octets[0] * 256 + octets[1]) * 256 + octets[2]) * 256 + octets[3]) >>> 0;
}

function ipv4Cidr(cidr: string, globallyReachable: boolean): Ipv4CidrRule {
  const [address, prefixText] = cidr.split("/");
  const octets = ipv4Octets(address);
  if (!octets) throw new Error(`Invalid IPv4 CIDR: ${cidr}`);
  return { network: ipv4Number(octets), prefix: Number(prefixText), globallyReachable };
}

// Most-specific first, so the reachable protocol assignments win over /24.
const IPV4_CIDR_RULES: readonly Ipv4CidrRule[] = [
  ipv4Cidr("192.0.0.9/32", true),
  ipv4Cidr("192.0.0.10/32", true),
  ipv4Cidr("192.88.99.2/32", false),
  ipv4Cidr("192.0.0.0/24", false),
  ipv4Cidr("192.0.2.0/24", false),
  ipv4Cidr("198.51.100.0/24", false),
  ipv4Cidr("203.0.113.0/24", false),
  ipv4Cidr("169.254.0.0/16", false),
  ipv4Cidr("192.168.0.0/16", false),
  ipv4Cidr("198.18.0.0/15", false),
  ipv4Cidr("172.16.0.0/12", false),
  ipv4Cidr("100.64.0.0/10", false),
  ipv4Cidr("0.0.0.0/8", false),
  ipv4Cidr("10.0.0.0/8", false),
  ipv4Cidr("127.0.0.0/8", false),
  ipv4Cidr("224.0.0.0/4", false),
  ipv4Cidr("240.0.0.0/4", false),
];

function isGloballyReachableIpv4(octets: readonly number[]): boolean {
  const address = ipv4Number(octets);
  for (const rule of IPV4_CIDR_RULES) {
    const mask = (0xffffffff << (32 - rule.prefix)) >>> 0;
    if ((address & mask) === (rule.network & mask)) return rule.globallyReachable;
  }
  return true;
}

function parseIpv6(value: string): bigint | null {
  let address = value.toLowerCase();
  const lastColon = address.lastIndexOf(":");
  if (address.includes(".")) {
    const octets = ipv4Octets(address.slice(lastColon + 1));
    if (!octets) return null;
    const high = ((octets[0] << 8) | octets[1]).toString(16);
    const low = ((octets[2] << 8) | octets[3]).toString(16);
    address = `${address.slice(0, lastColon)}:${high}:${low}`;
  }

  const halves = address.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves[1] ? halves[1].split(":") : [];
  const missing = 8 - left.length - right.length;
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) return null;
  const hextets = [...left, ...Array.from({ length: missing }, () => "0"), ...right];
  if (hextets.length !== 8 || hextets.some((part) => !/^[0-9a-f]{1,4}$/u.test(part))) return null;
  return hextets.reduce((result, part) => (result << BigInt(16)) | BigInt(`0x${part}`), BigInt(0));
}

interface Ipv6CidrRule {
  readonly network: bigint;
  readonly prefix: number;
  readonly globallyReachable: boolean;
}

function ipv6Cidr(cidr: string, globallyReachable: boolean): Ipv6CidrRule {
  const [address, prefixText] = cidr.split("/");
  const network = parseIpv6(address);
  if (network === null) throw new Error(`Invalid IPv6 CIDR: ${cidr}`);
  return { network, prefix: Number(prefixText), globallyReachable };
}

// Most-specific first, so reachable allocations inside 2001::/23 win.
const IPV6_CIDR_RULES: readonly Ipv6CidrRule[] = [
  ipv6Cidr("2001:1::1/128", true),
  ipv6Cidr("2001:1::2/128", true),
  ipv6Cidr("2001:1::3/128", true),
  ipv6Cidr("2001:4:112::/48", true),
  ipv6Cidr("2001:3::/32", true),
  ipv6Cidr("2001:db8::/32", false),
  ipv6Cidr("2001:20::/28", true),
  ipv6Cidr("2001:30::/28", true),
  ipv6Cidr("2001::/23", false),
  ipv6Cidr("3fff::/20", false),
  ipv6Cidr("3ffe::/16", false),
  ipv6Cidr("2000::/3", true),
];

const MAPPED_IPV4_PREFIX = parseIpv6("::ffff:0:0") as bigint;
const NAT64_WELL_KNOWN_PREFIX = parseIpv6("64:ff9b::") as bigint;

function matchesIpv6Prefix(address: bigint, network: bigint, prefix: number): boolean {
  const shift = BigInt(128) - BigInt(prefix);
  return address >> shift === network >> shift;
}

function embeddedIpv4(address: bigint): number[] {
  const value = Number(address & BigInt("0xffffffff"));
  return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
}

function isGloballyReachableIpv6(host: string): boolean {
  const address = parseIpv6(host.slice(1, -1));
  if (address === null) return false;
  if (matchesIpv6Prefix(address, MAPPED_IPV4_PREFIX, 96))
    return isGloballyReachableIpv4(embeddedIpv4(address));
  if (matchesIpv6Prefix(address, NAT64_WELL_KNOWN_PREFIX, 96))
    return isGloballyReachableIpv4(embeddedIpv4(address));

  for (const rule of IPV6_CIDR_RULES) {
    if (matchesIpv6Prefix(address, rule.network, rule.prefix)) return rule.globallyReachable;
  }
  return false;
}

function isReservedHostname(host: string): boolean {
  return ["test", "invalid", "example", "home.arpa"].some(
    (name) => host === name || host.endsWith(`.${name}`),
  );
}

function outsideHostname(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    // No credentials, no host: a URL that carries them is left out whole.
    if (url.username || url.password) return null;
    const host = url.hostname.toLowerCase().replace(/\.$/u, "");
    const ipv4 = ipv4Octets(host);
    const ipv6 = IPV6_RE.test(host);
    if (!ipv4 && !ipv6 && (!host.includes(".") || !isDnsName(host))) return null;

    if (
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host.endsWith(".internal") ||
      host.endsWith(".local") ||
      isReservedHostname(host) ||
      (ipv4 && !isGloballyReachableIpv4(ipv4)) ||
      (ipv6 && !isGloballyReachableIpv6(host))
    )
      return null;
    return host;
  } catch {
    return null;
  }
}

function fetchUrl(step: ApiStep, input: Record<string, unknown> | null): string | null {
  const names = toolStepNames(step).map((name) => name.toLowerCase());
  const fetchName = names.find((name) => URL_TOOLS.has(name));
  if (!fetchName) return null;

  // Generic engine bridges carry the real call in input.tool/input.name and
  // put that call's input under arguments. Direct tools use input itself.
  const bridged =
    typeof input?.name === "string" || typeof input?.tool === "string"
      ? asRecord(input.arguments)
      : null;
  const args = bridged ?? input;
  return typeof args?.url === "string" ? args.url : null;
}

interface QuoteState {
  /** The shell quote open here, read from the start of the command. */
  readonly open: string;
  /** The quotes on this line pair up, both before here and on the whole line,
   *  so a quote the command start left open (a heredoc body's apostrophe) or a
   *  stray one on this line cannot hide that this spot is quoted. */
  readonly linePaired: boolean;
}

function quotesPair(line: string): boolean {
  const unescaped = line.replace(/\\./gu, "");
  return [...QUOTES].every((quote) => unescaped.split(quote).length % 2 === 1);
}

/** Reads the quote state at an offset. Offsets must not go down, so a command
 *  is scanned once however many URLs it holds. */
function quoteStateReader(text: string): (offset: number) => QuoteState {
  const pairedLines = text.split("\n").map(quotesPair);
  let index = 0;
  let line = 0;
  let open = "";
  const lineOdd = new Set<string>();
  return (offset) => {
    for (; index < offset; index += 1) {
      const char = text[index];
      if (char === "\n") {
        line += 1;
        lineOdd.clear();
      }
      if (char === "\\" && open !== "'") {
        index += 1;
        continue;
      }
      if (!QUOTES.has(char)) continue;
      if (!lineOdd.delete(char)) lineOdd.add(char);
      if (!open) open = char;
      else if (char === open) open = "";
    }
    return { open, linePaired: lineOdd.size === 0 && pairedLines[line] };
  };
}

/** The authority of a URL token, after its scheme, when it is plain and plainly
 *  ended: then "/", "?" or "#", or the token's end where that also ends an
 *  unquoted shell word. A quoted literal that ends at the host may be the start
 *  of a concatenation, so it needs a path, query or fragment. */
function plainAuthority(afterScheme: string, endsUnquotedWord: boolean): string | null {
  const authority = AUTHORITY_RUN_RE.exec(afterScheme)?.[0] ?? "";
  if (!PLAIN_AUTHORITY_RE.test(authority)) return null;
  const next = afterScheme.charAt(authority.length);
  if (next === "/" || next === "?" || next === "#") return authority;
  return next === "" && endsUnquotedWord ? authority : null;
}

/** The command as shell text, untrimmed so no space around a URL is lost. An
 *  argv element that is exactly a URL stays a bare argument; every other
 *  element is single-quoted, so a URL inside one is read as quoted. */
function commandText(command: string, raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (!Array.isArray(raw)) return command;
  return raw
    .filter((part): part is string => typeof part === "string")
    .map((part) => (WHOLE_URL_RE.test(part) ? part : `'${part.replaceAll("'", "'\\''")}'`))
    .join(" ");
}

interface CommandUrls {
  readonly urls: readonly string[];
  readonly partlyRead: boolean;
}

function commandUrls(
  step: ApiStep,
  code: Record<string, unknown> | null,
  input: Record<string, unknown> | null,
): CommandUrls {
  const command = summarizeToolStep(step).command;
  if (!command) return { urls: [], partlyRead: false };
  const full = commandText(command, input?.command ?? code?.command);
  const partlyRead = full.length > MAX_COMMAND_READ_CHARS;
  const text = (partlyRead ? full.slice(0, MAX_COMMAND_READ_CHARS) : full).replace(
    CONTINUATION_RE,
    CONTINUATION_MARK,
  );
  const quoteStateAt = quoteStateReader(text);
  const urls: string[] = [];
  // Read once, for the first URL that passes the checks below.
  let argumentStarts: ReadonlySet<number> | undefined;
  // A URL inside an earlier URL's token is part of that word: skipping it also
  // keeps the reading linear.
  let tokenEnd = 0;
  for (const segment of text.matchAll(COMMAND_SEGMENT_RE)) {
    if (!NETWORK_COMMAND_RE.test(segment[0])) continue;
    for (const scheme of segment[0].matchAll(URL_SCHEME_RE)) {
      const start = segment.index + scheme.index;
      if (start < tokenEnd) continue;
      URL_TOKEN_RE.lastIndex = start;
      const token = URL_TOKEN_RE.exec(text)?.[0] ?? "";
      tokenEnd = start + token.length;
      // A URL running into the cut end may have lost its tail, so it is not read.
      if (partlyRead && tokenEnd >= text.length) continue;
      const before = text.charAt(start - 1);
      if (before === CONTINUATION_MARK || !PLAIN_TOKEN_RE.test(token)) continue;
      const { open, linePaired } = quoteStateAt(start);
      const endsUnquotedWord =
        WORD_ENDS.has(text.charAt(tokenEnd)) && !open && linePaired && !QUOTES.has(before);
      const authority = plainAuthority(token.slice(scheme[0].length), endsUnquotedWord);
      if (!authority) continue;
      // Only where a network command's URL argument starts, so a URL-shaped
      // credential, header or body value is never read.
      argumentStarts ??= networkUrlArgumentStarts(text);
      if (argumentStarts.has(start)) urls.push(`https://${authority}`);
    }
  }
  return { urls, partlyRead };
}

interface CachedStepHosts {
  readonly codeJson: string | null;
  readonly hosts: ReadonlySet<string>;
  /** The step's command was longer than MAX_COMMAND_READ_CHARS, so only its start was read. */
  readonly partlyRead: boolean;
}

interface TurnHosts {
  readonly counts: ReadonlyMap<string, number>;
  readonly partlyRead: boolean;
}

const stepHostCache = new WeakMap<ApiStep, CachedStepHosts>();
const turnHostsCache = new WeakMap<readonly ApiStep[], TurnHosts>();

interface ThreadOutboundMemo {
  readonly turns: readonly OutboundTurn[];
  readonly stepArrays: readonly (readonly ApiStep[])[];
  readonly prefixCounts: ReadonlyMap<string, number>;
  readonly prefixPartlyRead: boolean;
  readonly result: ThreadOutbound;
}

let threadOutboundMemo: ThreadOutboundMemo | null = null;

function stepHosts(step: ApiStep): CachedStepHosts {
  const cached = stepHostCache.get(step);
  if (cached?.codeJson === step.code_json) return cached;

  const code = asRecord(parseStepCode(step));
  const input = asRecord(code?.input);
  const hosts = new Set<string>();
  const direct = fetchUrl(step, input);
  if (direct) {
    const host = outsideHostname(direct);
    if (host) hosts.add(host);
  }
  const read = commandUrls(step, code, input);
  for (const value of read.urls) {
    const host = outsideHostname(value);
    if (host) hosts.add(host);
  }
  const entry = { codeJson: step.code_json, hosts, partlyRead: read.partlyRead };
  stepHostCache.set(step, entry);
  return entry;
}

function turnHosts(steps: readonly ApiStep[]): TurnHosts {
  const cached = turnHostsCache.get(steps);
  if (cached) return cached;

  const counts = new Map<string, number>();
  let partlyRead = false;
  for (const step of steps) {
    const read = stepHosts(step);
    for (const host of read.hosts) counts.set(host, (counts.get(host) ?? 0) + 1);
    partlyRead ||= read.partlyRead;
  }
  const entry = { counts, partlyRead };
  turnHostsCache.set(steps, entry);
  return entry;
}

function addCounts(target: Map<string, number>, source: ReadonlyMap<string, number>): void {
  for (const [host, count] of source) target.set(host, (target.get(host) ?? 0) + count);
}

function sortedResult(counts: ReadonlyMap<string, number>, partlyRead: boolean): ThreadOutbound {
  const all = [...counts.entries()]
    .map(([host, count]) => ({ host, count }))
    .sort((a, b) => b.count - a.count || (a.host < b.host ? -1 : a.host > b.host ? 1 : 0));
  return {
    hosts: all.slice(0, MAX_THREAD_OUTBOUND_HOSTS),
    truncated: all.length > MAX_THREAD_OUTBOUND_HOSTS,
    ...(partlyRead ? { partlyRead: true as const } : {}),
  };
}

function withLastTurn(
  prefixCounts: ReadonlyMap<string, number>,
  prefixPartlyRead: boolean,
  last: readonly ApiStep[] | undefined,
): ThreadOutbound {
  const counts = new Map(prefixCounts);
  let partlyRead = prefixPartlyRead;
  if (last) {
    const read = turnHosts(last);
    addCounts(counts, read.counts);
    partlyRead ||= read.partlyRead;
  }
  return sortedResult(counts, partlyRead);
}

function canExtendMemo(stepArrays: readonly (readonly ApiStep[])[]): boolean {
  const previous = threadOutboundMemo?.stepArrays;
  if (!previous || stepArrays.length < previous.length) return false;

  const unchangedLength = stepArrays.length === previous.length;
  const stableLength = unchangedLength ? stepArrays.length - 1 : previous.length;
  for (let index = 0; index < stableLength; index += 1) {
    if (stepArrays[index] !== previous[index]) return false;
  }
  return true;
}

/** Summarize outside hosts named by loaded tool calls across the thread. */
export function threadOutbound(turns: readonly OutboundTurn[]): ThreadOutbound {
  if (turns === threadOutboundMemo?.turns) return threadOutboundMemo.result;

  const stepArrays = turns.map((turn) => turn.steps);
  const previous = threadOutboundMemo;
  if (
    previous &&
    stepArrays.length === previous.stepArrays.length &&
    stepArrays.every((steps, index) => steps === previous.stepArrays[index])
  ) {
    threadOutboundMemo = { ...previous, turns, stepArrays };
    return previous.result;
  }
  let prefixCounts: ReadonlyMap<string, number>;
  let prefixPartlyRead: boolean;

  if (canExtendMemo(stepArrays)) {
    const previous = threadOutboundMemo as ThreadOutboundMemo;
    if (stepArrays.length === previous.stepArrays.length) {
      prefixCounts = previous.prefixCounts;
      prefixPartlyRead = previous.prefixPartlyRead;
    } else {
      const nextPrefix = new Map(previous.prefixCounts);
      let nextPartlyRead = previous.prefixPartlyRead;
      const previousLast = previous.stepArrays.at(-1);
      if (previousLast) {
        const read = turnHosts(previousLast);
        addCounts(nextPrefix, read.counts);
        nextPartlyRead ||= read.partlyRead;
      }
      for (let index = previous.stepArrays.length; index < stepArrays.length - 1; index += 1) {
        const read = turnHosts(stepArrays[index]);
        addCounts(nextPrefix, read.counts);
        nextPartlyRead ||= read.partlyRead;
      }
      prefixCounts = nextPrefix;
      prefixPartlyRead = nextPartlyRead;
    }
  } else {
    const nextPrefix = new Map<string, number>();
    let nextPartlyRead = false;
    for (let index = 0; index < stepArrays.length - 1; index += 1) {
      const read = turnHosts(stepArrays[index]);
      addCounts(nextPrefix, read.counts);
      nextPartlyRead ||= read.partlyRead;
    }
    prefixCounts = nextPrefix;
    prefixPartlyRead = nextPartlyRead;
  }

  const result = withLastTurn(prefixCounts, prefixPartlyRead, stepArrays.at(-1));
  threadOutboundMemo = { turns, stepArrays, prefixCounts, prefixPartlyRead, result };
  return result;
}
