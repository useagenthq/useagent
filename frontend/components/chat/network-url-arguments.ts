// Where the URLs a network command is given start in a shell command's text.
// Only URL arguments count: a curl or wget operand (and curl's --url value),
// the -Uri value or first positional argument of Invoke-WebRequest or
// Invoke-RestMethod, and the first string argument of an HTTP client call such
// as fetch or requests.get. No option's value is read, so a credential, header,
// cookie or request body is never taken for a URL. A word of another command
// that holds shell syntax (bash -c '...', node -e '...') and a heredoc body are
// read again as text of their own, so a network command written there still
// counts; one written inside a network command's own option value does not.

/** The command text keeps each backslash-newline continuation as this
 *  character; a shell word runs on across it. */
export const CONTINUATION_MARK = String.fromCharCode(0);

const SHELL_BLANKS = new Set([" ", "\t"]);
// Each ends a word and the simple command it is in. Redirections are among
// them, so a redirect target is never read as an argument.
const SHELL_BREAKS = new Set(["\n", ";", "&", "|", "(", ")", "<", ">", "`"]);
// What a backslash escapes inside double quotes.
const DOUBLE_QUOTE_ESCAPES = new Set(['"', "\\", "$", "`"]);
// A word holding one of these reads as more than itself when read again.
const SHELL_SYNTAX_RE = /[ \t\n;&|()<>`'"\\]/u;
const URL_START_RE = /^https?:\/\//iu;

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

/** A shell word: its value once quotes and escapes are removed, the command
 *  text offset of each value character, and the span of its source in the
 *  text read. */
interface ShellWord {
  readonly value: string;
  readonly offsets: readonly number[];
  readonly start: number;
  readonly end: number;
}

interface ShellText {
  /** Simple commands, each the words up to a separator. */
  readonly commands: readonly (readonly ShellWord[])[];
  /** Heredoc bodies, as [start, end) spans of the text read. */
  readonly bodies: readonly (readonly [number, number])[];
}

/** Reads shell text into simple commands of words, following quotes, escapes
 *  and heredocs closely enough to tell a command's arguments apart. `offsetOf`
 *  maps an index of `text` to its offset in the command text. */
function readShell(text: string, offsetOf: (index: number) => number): ShellText {
  const commands: ShellWord[][] = [];
  const bodies: [number, number][] = [];
  const heredocs: { readonly delimiter: string; readonly stripTabs: boolean }[] = [];
  let words: ShellWord[] = [];
  let value = "";
  let offsets: number[] = [];
  let start = -1;
  // Set by << or <<-: the next word is a heredoc delimiter, not an argument.
  let delimiterStripsTabs: boolean | null = null;

  const take = (index: number) => {
    value += text[index];
    offsets.push(offsetOf(index));
  };
  const endWord = (end: number) => {
    if (start < 0) return;
    if (delimiterStripsTabs === null) words.push({ value, offsets, start, end });
    else heredocs.push({ delimiter: value, stripTabs: delimiterStripsTabs });
    delimiterStripsTabs = null;
    value = "";
    offsets = [];
    start = -1;
  };
  const endCommand = () => {
    if (words.length > 0) commands.push(words);
    words = [];
  };
  // The bodies of the heredocs opened on a line follow it in order, each up to
  // a line holding only its delimiter (after leading tabs, for <<-).
  const skipBodies = (from: number): number => {
    let at = from;
    for (const { delimiter, stripTabs } of heredocs) {
      const bodyStart = at;
      let bodyEnd = text.length;
      while (at < text.length) {
        const newline = text.indexOf("\n", at);
        const lineEnd = newline < 0 ? text.length : newline;
        const line = text.slice(at, lineEnd);
        const lineStart = at;
        at = lineEnd + 1;
        if ((stripTabs ? line.replace(/^\t+/u, "") : line) === delimiter) {
          bodyEnd = lineStart;
          break;
        }
      }
      bodies.push([bodyStart, bodyEnd]);
    }
    heredocs.length = 0;
    return at;
  };

  let index = 0;
  while (index < text.length) {
    const char = text[index];
    if (char === CONTINUATION_MARK) {
      index += 1;
    } else if (SHELL_BLANKS.has(char)) {
      endWord(index);
      index += 1;
    } else if (SHELL_BREAKS.has(char)) {
      endWord(index);
      endCommand();
      if (text.startsWith("<<<", index)) {
        index += 3;
      } else if (text.startsWith("<<", index)) {
        delimiterStripsTabs = text[index + 2] === "-";
        index += delimiterStripsTabs ? 3 : 2;
      } else {
        index = char === "\n" && heredocs.length > 0 ? skipBodies(index + 1) : index + 1;
      }
    } else {
      if (start < 0) start = index;
      if (char === "'") {
        const close = text.indexOf("'", index + 1);
        const end = close < 0 ? text.length : close;
        for (let at = index + 1; at < end; at += 1) take(at);
        index = end + 1;
      } else if (char === '"') {
        let at = index + 1;
        for (; at < text.length && text[at] !== '"'; at += 1) {
          if (text[at] === "\\" && DOUBLE_QUOTE_ESCAPES.has(text[at + 1])) at += 1;
          if (text[at] !== CONTINUATION_MARK) take(at);
        }
        index = at + 1;
      } else if (char === "\\") {
        if (index + 1 < text.length) take(index + 1);
        index += 2;
      } else {
        take(index);
        index += 1;
      }
    }
  }
  endWord(text.length);
  endCommand();
  return { commands, bodies };
}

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
      const name = value.slice(2);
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
 *  reading again as text of its own each heredoc body and each word of another
 *  command that holds shell syntax. */
function addUrlArgumentStarts(
  text: string,
  offsetOf: (index: number) => number,
  starts: Set<number>,
): void {
  const { commands, bodies } = readShell(text, offsetOf);
  // A client call counts where its code is read as text of its own: never
  // inside a network command's arguments, a heredoc body or a word read again.
  const readElsewhere = new Uint8Array(text.length);
  for (const words of commands) {
    const toolIndex = words.findIndex((word) => networkTool(word.value) !== null);
    const tool = toolIndex < 0 ? null : networkTool(words[toolIndex].value);
    for (const word of tool === null ? words : words.slice(0, toolIndex)) {
      if (!SHELL_SYNTAX_RE.test(word.value)) continue;
      readElsewhere.fill(1, word.start, word.end);
      addUrlArgumentStarts(word.value, (index) => word.offsets[index], starts);
    }
    if (tool === null) continue;
    readElsewhere.fill(1, words[toolIndex].start, words[words.length - 1].end);
    const args = words.slice(toolIndex + 1);
    const urls = tool === "powershell" ? powershellUrlArguments(args) : cliUrlArguments(tool, args);
    for (const url of urls) {
      if (URL_START_RE.test(url.value)) starts.add(url.offsets[0]);
    }
  }
  for (const [start, end] of bodies) {
    readElsewhere.fill(1, start, end);
    addUrlArgumentStarts(text.slice(start, end), (index) => offsetOf(start + index), starts);
  }
  for (const match of text.matchAll(CLIENT_CALL_URL_RE)) {
    const index = match.index + match[0].length;
    if (readElsewhere[index] === 0) starts.add(offsetOf(index));
  }
}

/** The offsets in `text`, shell command text with each continuation kept as
 *  CONTINUATION_MARK, where a network command's URL arguments start, in order. */
export function networkUrlArgumentStarts(text: string): number[] {
  const starts = new Set<number>();
  addUrlArgumentStarts(text, (index) => index, starts);
  return [...starts].toSorted((a, b) => a - b);
}
