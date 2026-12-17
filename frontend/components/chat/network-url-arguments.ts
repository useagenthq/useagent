// Where the URLs a network command is given start in a shell command's text.
// Only URL arguments count: a curl or wget operand (and curl's --url value),
// the -Uri value or first positional argument of Invoke-WebRequest or
// Invoke-RestMethod, and the first string argument of an HTTP client call such
// as fetch or requests.get in code an interpreter runs (client-call-urls.ts).
// No option's value is read, so a credential, header, cookie or request body
// is never taken for a URL.
//
// A word written as a network command's name marks one wherever it stands in a
// simple command, so one behind sudo, env, xargs or docker exec counts, as does
// one only mentioned, as in `echo curl https://example.com`. Other text is read
// again only where a program runs it (shell-runners.ts): the commands a shell
// is given with -c, the code an interpreter is given with -e or -c, attached or
// not, what ssh, eval or another command runner is given, and the stdin text
// (heredoc or here-string) of any of them; output piped into one counts as
// given to it. A heredoc or here-string that cat or tee writes into a script
// file is read as that script, run by the program its #! line names or else
// the one its file name's extension stands for (.sh, .py, .js and the like).
// Command substitutions are always read, as the shell runs them. Everything
// else is data and is not read: another command's arguments, a heredoc that
// cat prints or writes into another file, a script's arguments, and a network
// command's own heredoc or here-string, its request body.

import { clientCallUrlStarts } from "./client-call-urls";
import { codeStart, commandReading, type Runner, scriptRunner, writtenName } from "./shell-runners";
import { readShell, type ShellCommand, type ShellWord } from "./shell-words";

// A word holding one of these reads as more than itself when read again.
const SHELL_SYNTAX_RE = /[ \t\n;&|()<>`'"\\]/u;
const URL_START_RE = /^https?:\/\//iu;
// PowerShell may build a URL inside parentheses, as in ("https://..." + $path):
// then it starts after the parenthesis and the string's opening quote.
const EXPRESSION_START_RE = /^\$?\(\s*["']?/u;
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
// With any of these, curl or wget prints its help, manual or version and
// fetches nothing, wherever the option stands.
const NO_TRANSFER_OPTIONS = { curl: ["help", "manual", "version"], wget: ["help", "version"] };
const NO_TRANSFER_FLAGS = { curl: "hMV", wget: "hV" };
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

type NetworkTool = "curl" | "wget" | "powershell";

function networkTool(name: string | null): NetworkTool | null {
  if (name === "curl" || name === "wget") return name;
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

/** A curl or wget line's URL arguments: its operands, and curl's --url value;
 *  none when it only prints its help, manual or version. */
function cliUrlArguments(tool: "curl" | "wget", args: readonly ShellWord[]): ShellWord[] {
  const valueFlags = tool === "curl" ? CURL_VALUE_FLAGS : WGET_VALUE_FLAGS;
  const urls: ShellWord[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const { value } = args[index];
    if (value === "--") return [...urls, ...args.slice(index + 1)];
    if (value.startsWith("--")) {
      const name = tool === "curl" ? value.slice(2).replace(CURL_EXPAND_RE, "") : value.slice(2);
      if (NO_TRANSFER_OPTIONS[tool].includes(name)) return [];
      if (tool === "curl" && name === "url" && index + 1 < args.length) urls.push(args[index + 1]);
      if (longOptionTakesValue(tool, name)) index += 1;
    } else if (value.startsWith("-") && value.length > 1) {
      // Bundled short options: the first that takes a value takes the rest of
      // the word, or the next word when it ends the bundle.
      let flag = 1;
      while (flag < value.length && !valueFlags.includes(value[flag])) {
        if (NO_TRANSFER_FLAGS[tool].includes(value[flag])) return [];
        flag += 1;
      }
      if (flag === value.length - 1) index += 1;
    } else {
      urls.push(args[index]);
    }
  }
  return urls;
}

/** The braces that a word's text opens less those it closes, outside quotes. */
function braceBalance(written: string): number {
  let balance = 0;
  let quote: string | null = null;
  for (let at = 0; at < written.length; at += 1) {
    const char = written[at];
    if (char === "\\" && quote !== "'") at += 1;
    else if (quote !== null) quote = char === quote ? null : quote;
    else if (char === "'" || char === '"') quote = char;
    else if (char === "{") balance += 1;
    else if (char === "}") balance -= 1;
  }
  return balance;
}

/** An Invoke-WebRequest or Invoke-RestMethod line's URL argument: the -Uri
 *  value, or else the first positional argument, Uri being the one positional
 *  parameter. Any other parameter's value is skipped (-Name value, -Name:value
 *  or -Name: value), and a hashtable or script block value, one written from an
 *  unquoted { or @{, with every word up to its closing brace. */
function powershellUrlArguments(args: readonly ShellWord[], text: string): ShellWord[] {
  let positional: ShellWord | null = null;
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index];
    if (!word.value.startsWith("-") || word.value.length < 2) {
      positional ??= word;
      continue;
    }
    const colon = word.value.indexOf(":");
    const name = word.value.slice(1, colon < 0 ? undefined : colon).toLowerCase();
    // The value as written, quotes and all.
    let written: string;
    if (colon >= 0 && colon < word.value.length - 1) {
      const from = colon + 1;
      if (name === "uri") {
        return [{ ...word, value: word.value.slice(from), offsets: word.offsets.slice(from) }];
      }
      const source = text.slice(word.start, word.end);
      written = source.slice(source.indexOf(":") + 1);
    } else if (colon < 0 && POWERSHELL_SWITCHES.has(name)) {
      continue;
    } else {
      index += 1;
      if (index === args.length) break;
      if (name === "uri") return [args[index]];
      written = text.slice(args[index].start, args[index].end);
    }
    if (!written.startsWith("{") && !written.startsWith("@{")) continue;
    let depth = braceBalance(written);
    while (depth > 0 && index + 1 < args.length) {
      index += 1;
      depth += braceBalance(text.slice(args[index].start, args[index].end));
    }
  }
  return positional ? [positional] : [];
}

/** The files a command writes the text it reads on stdin into: where cat,
 *  when it reads no file operand, or tee writes its output, and tee's file
 *  operands. */
function stdinFiles(command: ShellCommand, names: readonly (string | null)[]): string[] {
  const writer = names.findIndex((name) => name === "cat" || name === "tee");
  if (writer < 0) return [];
  const operands = command.words
    .slice(writer + 1)
    .map(({ value }) => value)
    .filter((value) => value === "-" || !value.startsWith("-"));
  const outputs = command.outputs.map(({ value }) => value);
  if (names[writer] === "tee") return [...outputs, ...operands];
  return operands.length === 0 || operands.includes("-") ? outputs : [];
}

/** Adds to `starts` the command text offset of each client call URL in code. */
function addClientCallStarts(code: string, offsetOf: OffsetOf, starts: Set<number>): void {
  for (const index of clientCallUrlStarts(code)) starts.add(offsetOf(index));
}

/** Adds to `starts` the command text offset of each URL argument in shell
 *  `text`, reading again what a runner is given and each command
 *  substitution. `depth` counts the readings `text` is inside. */
function addUrlArgumentStarts(
  text: string,
  offsetOf: OffsetOf,
  starts: Set<number>,
  depth: number,
): void {
  const commands = readShell(text, offsetOf);
  const readAgain = (runner: Runner, inner: string, innerOffsetOf: OffsetOf) => {
    if (runner === "code") addClientCallStarts(inner, innerOffsetOf, starts);
    else if (depth < MAX_NESTED_READS)
      addUrlArgumentStarts(inner, innerOffsetOf, starts, depth + 1);
  };
  const readSpan = (runner: Runner, [start, end]: readonly [number, number]) =>
    readAgain(runner, text.slice(start, end), (index) => offsetOf(start + index));
  const readSubstitutions = (spans: readonly (readonly [number, number])[]) => {
    for (const span of spans) readSpan("shell", span);
  };
  // A word a runner is given is read again whole, and any word for the
  // command substitutions in it.
  const readWord = (word: ShellWord, runner: Runner | null) => {
    if (runner === "code") {
      const from = codeStart(word.value);
      readAgain("code", word.value.slice(from), (index) => word.offsets[from + index]);
    } else if (runner === "shell" && SHELL_SYNTAX_RE.test(word.value)) {
      readAgain("shell", word.value, (index) => word.offsets[index]);
      return;
    }
    readSubstitutions(word.substitutions);
  };
  const readings = commands.map(({ words }) => {
    const names = words.map((word) => writtenName(word, text));
    const toolIndex = names.findIndex((name) => networkTool(name) !== null);
    return { names, toolIndex, reading: commandReading(words, names) };
  });
  // How each command's stdin is run. A network command's own stdin is its
  // request body. One that names no program passes its stdin on, as cat or
  // tee does, to the command its output is piped into.
  const stdins: (Runner | null)[] = [];
  for (let index = commands.length - 1; index >= 0; index -= 1) {
    const { toolIndex, reading } = readings[index];
    const pipedInto = commands[index].piped ? (stdins[index + 1] ?? null) : null;
    const runsNone = reading.firstRunner === commands[index].words.length;
    stdins[index] = toolIndex >= 0 ? null : runsNone ? pipedInto : reading.stdin;
  }
  for (const [index, command] of commands.entries()) {
    const { names, toolIndex, reading } = readings[index];
    // A command piped into a runner gives it the words written before any
    // program it names.
    const pipedInto = command.piped ? (stdins[index + 1] ?? null) : null;
    for (const [position, word] of command.words.entries()) {
      const given = position < reading.firstRunner ? pipedInto : reading.words[position];
      readWord(word, toolIndex >= 0 && position >= toolIndex ? null : given);
    }
    for (const target of command.targets) readWord(target, null);
    const stdin = stdins[index];
    // Text that cat or tee writes into a script file, and passes on to no
    // other command, is read as that script.
    const files =
      stdin === null && toolIndex < 0 && !command.piped ? stdinFiles(command, names) : [];
    const runnerOf = (script: string) =>
      stdin ?? (files.length > 0 ? scriptRunner(script, files) : null);
    for (const { body, substitutions } of command.heredocs) {
      const lineEnd = text.indexOf("\n", body[0]);
      const runner = runnerOf(
        text.slice(body[0], lineEnd < 0 ? body[1] : Math.min(lineEnd, body[1])),
      );
      if (runner !== null) readSpan(runner, body);
      if (runner !== "shell") readSubstitutions(substitutions);
    }
    for (const word of command.hereStrings) readWord(word, runnerOf(word.value));
    const tool = networkTool(names[toolIndex]);
    if (tool === null) continue;
    const args = command.words.slice(toolIndex + 1);
    const urls =
      tool === "powershell" ? powershellUrlArguments(args, text) : cliUrlArguments(tool, args);
    for (const url of urls) {
      const from =
        tool === "powershell" ? (EXPRESSION_START_RE.exec(url.value)?.[0].length ?? 0) : 0;
      if (URL_START_RE.test(url.value.slice(from))) starts.add(url.offsets[from]);
    }
  }
}

/** The offsets in `text`, shell command text with each continuation kept as
 *  CONTINUATION_MARK, where a network command's URL arguments start. */
export function networkUrlArgumentStarts(text: string): ReadonlySet<number> {
  const starts = new Set<number>();
  addUrlArgumentStarts(text, (index) => index, starts, 0);
  return starts;
}
