// Where the URLs a network command is given start in a shell command's text.
// Only URL arguments count: a curl or wget operand (and curl's --url value),
// the -Uri value or first positional argument of Invoke-WebRequest or
// Invoke-RestMethod, and the first string argument of an HTTP client call such
// as fetch or requests.get. No option's value is read, so a credential, header,
// cookie or request body is never taken for a URL. A word of another command
// that holds shell syntax (bash -c '...', node -e '...'), a heredoc body and a
// command substitution inside double quotes are read again as text of their
// own, so a network command written there still counts; one written inside a
// network command's own option value as plain text does not.

import { readShell, type ShellWord } from "./shell-words";

// A word holding one of these reads as more than itself when read again.
const SHELL_SYNTAX_RE = /[ \t\n;&|()<>`'"\\]/u;
const URL_START_RE = /^https?:\/\//iu;
// curl 8.3 and later also read any option as --expand-<name>.
const CURL_EXPAND_RE = /^expand-/u;
// Text read again inside text read again nests a few levels in real commands
// (ssh, then bash -c, then python -c, then a heredoc). Past this depth it is
// left unread: each depth reads the text at most once more, so the bound keeps
// the reading linear and its recursion shallow for any input.
const MAX_NESTED_READS = 16;

type OffsetOf = (index: number) => number;

// The options that curl 8.7.1 (`curl --help all`) and GNU Wget 1.24.5 (its
// getopt table, hidden aliases included) refuse without a value.
const CURL_VALUE_OPTIONS = new Set(
  `abstract-unix-socket alt-svc aws-sigv4 cacert capath cert cert-type ciphers config
    connect-timeout connect-to continue-at cookie cookie-jar create-file-mode crlfile curves
    data data-ascii data-binary data-raw data-urlencode delegation dns-interface dns-ipv4-addr
    dns-ipv6-addr dns-servers doh-url dump-header egd-file engine etag-compare etag-save
    expect100-timeout form form-string ftp-account ftp-alternative-to-user ftp-method ftp-port
    ftp-ssl-ccc-mode happy-eyeballs-timeout-ms haproxy-clientip header hostpubmd5 hostpubsha256
    hsts interface ipfs-gateway json keepalive-time key key-type krb libcurl limit-rate
    local-port login-options mail-auth mail-from mail-rcpt max-filesize max-redirs max-time
    netrc-file noproxy oauth2-bearer output output-dir parallel-max pass pinnedpubkey preproxy
    proto proto-default proto-redir proxy proxy-cacert proxy-capath proxy-cert proxy-cert-type
    proxy-ciphers proxy-crlfile proxy-header proxy-key proxy-key-type proxy-pass
    proxy-pinnedpubkey proxy-service-name proxy-tls13-ciphers proxy-tlsauthtype
    proxy-tlspassword proxy-tlsuser proxy-user proxy1.0 pubkey quote random-file range rate
    referer request request-target resolve retry retry-delay retry-max-time sasl-authzid
    service-name socks4 socks4a socks5 socks5-gssapi-service socks5-hostname speed-limit
    speed-time stderr telnet-option tftp-blksize time-cond tls-max tls13-ciphers tlsauthtype
    tlspassword tlsuser trace trace-ascii trace-config unix-socket upload-file url url-query
    user user-agent variable write-out`.split(/\s+/u),
);
const CURL_VALUE_FLAGS = "bcdemortuwxyzACDEFHKPQTUXY";
const WGET_VALUE_OPTIONS: readonly string[] =
  `accept accept-regex append-output base bind-address body-data body-file ca-certificate
    ca-directory certificate certificate-type ciphers compression config connect-timeout
    crl-file cut-dirs default-page directory-prefix dns-timeout domains dot-style egd-file
    exclude-directories exclude-domains execute follow-tags ftp-password ftp-user header
    hsts-file http-passwd http-password http-user ignore-tags include-directories input-file
    level limit-rate load-cookies local-encoding max-redirect method no output-document
    output-file password pinnedpubkey post-data post-file prefer-family private-key
    private-key-type progress proxy__compat proxy-passwd proxy-password proxy-user quota
    random-file read-timeout referer regex-type reject reject-regex rejected-log
    remote-encoding retry-on-http-error save-cookies secure-protocol start-pos timeout tries
    use-askpass user user-agent wait waitretry warc-dedup warc-file warc-header warc-max-size
    warc-tempdir`.split(/\s+/u);
const WGET_VALUE_FLAGS = "aeilnotwABDIOPQRTUXY";
// The switches of Invoke-WebRequest and Invoke-RestMethod (PowerShell 7.7) and
// the common ones; every other parameter takes a value.
const POWERSHELL_SWITCHES = new Set(
  `UseBasicParsing AllowUnencryptedAuthentication UseDefaultCredentials SkipCertificateCheck
    DisableKeepAlive SkipHeaderValidation AllowInsecureRedirect PreserveAuthorizationOnRedirect
    PreserveHttpMethodOnRedirect ProxyUseDefaultCredentials NoProxy PassThru Resume
    SkipHttpErrorCheck FollowRelLink Verbose Debug`
    .toLowerCase()
    .split(/\s+/u),
);

// The first argument of an HTTP client call when it is a string literal (a
// prefixed one such as a Python f-string too), or the one after a quoted HTTP
// method, as in requests.request("GET", url). The match ends where the URL
// starts.
const CLIENT_CALL_URL_RE =
  /(?:\b(?:fetch|urlopen)|\b(?:requests|httpx)\.(?:get|head|post|put|patch|delete|request)|\baxios(?:\.(?:get|head|post|put|patch|delete|request))?|\bhttps?\.(?:get|request))\s*\(\s*(?:(["'])(?:get|head|post|put|patch|delete|options)\1\s*,\s*)?(?:[bfru]{1,2})?["'`](?=https?:\/\/)/giu;

type NetworkTool = "curl" | "wget" | "powershell";

function networkTool(word: string): NetworkTool | null {
  const name = word
    .slice(Math.max(word.lastIndexOf("/"), word.lastIndexOf("\\")) + 1)
    .toLowerCase();
  if (name === "curl" || name === "curl.exe") return "curl";
  if (name === "wget" || name === "wget.exe") return "wget";
  return name === "invoke-webrequest" || name === "invoke-restmethod" ? "powershell" : null;
}

/** Whether a long option takes the next word as its value. curl reads only
 *  whole names and never --name=value. Wget's getopt also reads --name=value
 *  and any unambiguous abbreviation, so a name that starts a value option's
 *  name is read as one. */
function longOptionTakesValue(tool: "curl" | "wget", name: string): boolean {
  if (tool === "curl") return CURL_VALUE_OPTIONS.has(name);
  return !name.includes("=") && WGET_VALUE_OPTIONS.some((option) => option.startsWith(name));
}

/** A curl or wget line's URL arguments: its operands, and curl's --url value. */
function cliUrlArguments(tool: "curl" | "wget", args: readonly ShellWord[]): ShellWord[] {
  const valueFlags = tool === "curl" ? CURL_VALUE_FLAGS : WGET_VALUE_FLAGS;
  const urls: ShellWord[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const { value } = args[index];
    if (value === "--") return [...urls, ...args.slice(index + 1)];
    if (value.startsWith("--")) {
      const name = tool === "curl" ? value.slice(2).replace(CURL_EXPAND_RE, "") : value.slice(2);
      if (tool === "curl" && name === "url" && index + 1 < args.length) urls.push(args[index + 1]);
      if (longOptionTakesValue(tool, name)) index += 1;
    } else if (value.startsWith("-") && value.length > 1) {
      // Bundled short options: the first that takes a value takes the rest of
      // the word, or the next word when it ends the bundle.
      let flag = 1;
      while (flag < value.length && !valueFlags.includes(value[flag])) flag += 1;
      if (flag === value.length - 1) index += 1;
    } else {
      urls.push(args[index]);
    }
  }
  return urls;
}

function braceBalance(value: string): number {
  let balance = 0;
  for (const char of value) {
    if (char === "{") balance += 1;
    else if (char === "}") balance -= 1;
  }
  return balance;
}

/** An Invoke-WebRequest or Invoke-RestMethod line's URL argument: the -Uri
 *  value, or else the first positional argument, Uri being the one positional
 *  parameter. Any other parameter's value is skipped, and a hashtable or script
 *  block value with every word up to its closing brace. */
function powershellUrlArguments(args: readonly ShellWord[]): ShellWord[] {
  let positional: ShellWord | null = null;
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index];
    if (!word.value.startsWith("-") || word.value.length < 2) {
      positional ??= word;
      continue;
    }
    const colon = word.value.indexOf(":");
    const name = word.value.slice(1, colon < 0 ? undefined : colon).toLowerCase();
    if (name === "uri") {
      if (colon < 0) return args.slice(index + 1, index + 2);
      const from = colon + 1;
      return [{ ...word, value: word.value.slice(from), offsets: word.offsets.slice(from) }];
    }
    let value = "";
    if (colon >= 0) {
      value = word.value.slice(colon + 1);
    } else if (POWERSHELL_SWITCHES.has(name)) {
      continue;
    } else {
      index += 1;
      if (index < args.length) value = args[index].value;
    }
    let depth = braceBalance(value);
    while (depth > 0 && index + 1 < args.length) {
      index += 1;
      depth += braceBalance(args[index].value);
    }
  }
  return positional ? [positional] : [];
}

/** Adds to `starts` the command text offset of each URL argument in `text`,
 *  reading again as text of its own each heredoc body, each word of another
 *  command that holds shell syntax, and each command substitution inside
 *  double quotes of a word not read again whole. `depth` counts the readings
 *  `text` is inside. */
function addUrlArgumentStarts(
  text: string,
  offsetOf: OffsetOf,
  starts: Set<number>,
  depth: number,
): void {
  const { commands, bodies, comments } = readShell(text, offsetOf);
  // A client call counts only in code read here: not in a network command's
  // arguments, in text read again, or in a comment.
  const notCode = new Uint8Array(text.length);
  for (const [start, end] of comments) notCode.fill(1, start, end);
  const readAgain = (start: number, end: number, inner: string, innerOffsetOf: OffsetOf) => {
    notCode.fill(1, start, end);
    if (depth < MAX_NESTED_READS) addUrlArgumentStarts(inner, innerOffsetOf, starts, depth + 1);
  };
  const readSpanAgain = ([start, end]: readonly [number, number]) =>
    readAgain(start, end, text.slice(start, end), (index) => offsetOf(start + index));
  for (const words of commands) {
    const toolIndex = words.findIndex((word) => networkTool(word.value) !== null);
    const tool = toolIndex < 0 ? null : networkTool(words[toolIndex].value);
    for (const [position, word] of words.entries()) {
      if ((tool === null || position < toolIndex) && SHELL_SYNTAX_RE.test(word.value)) {
        readAgain(word.start, word.end, word.value, (index) => word.offsets[index]);
      } else {
        for (const span of word.substitutions) readSpanAgain(span);
      }
    }
    if (tool === null) continue;
    notCode.fill(1, words[toolIndex].start, words[words.length - 1].end);
    const args = words.slice(toolIndex + 1);
    const urls = tool === "powershell" ? powershellUrlArguments(args) : cliUrlArguments(tool, args);
    for (const url of urls) {
      if (URL_START_RE.test(url.value)) starts.add(url.offsets[0]);
    }
  }
  for (const body of bodies) readSpanAgain(body);
  for (const match of text.matchAll(CLIENT_CALL_URL_RE)) {
    const index = match.index + match[0].length;
    if (notCode[index] === 0) starts.add(offsetOf(index));
  }
}

/** The offsets in `text`, shell command text with each continuation kept as
 *  CONTINUATION_MARK, where a network command's URL arguments start, in order. */
export function networkUrlArgumentStarts(text: string): number[] {
  const starts = new Set<number>();
  addUrlArgumentStarts(text, (index) => index, starts, 0);
  return [...starts].toSorted((a, b) => a - b);
}
