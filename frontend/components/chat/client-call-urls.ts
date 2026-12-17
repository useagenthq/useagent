// Where the URL argument of an HTTP client call starts in code an interpreter
// runs: the first argument of fetch, urlopen, requests.*, httpx.*, axios or
// http(s).get or request when it is a string literal (a prefixed or
// triple-quoted Python one too, or a url= keyword argument), or, for
// requests.request and httpx.request, the one after a quoted HTTP method. The
// call's opening parenthesis and the URL are on one line, any spacing between
// them aside, and a call written inside a string literal or a comment is not
// read.

// The match ends where the URL starts. [^\S\n\r\u2028\u2029] is any space but a
// line break.
const CLIENT_CALL_URL_RE =
  /(?:\b(?:requests|httpx)\.request[^\S\n\r\u2028\u2029]*\([^\S\n\r\u2028\u2029]*(?:(["'])(?:get|head|post|put|patch|delete|options)\1[^\S\n\r\u2028\u2029]*,[^\S\n\r\u2028\u2029]*)?|(?:\b(?:fetch|urlopen)|\b(?:requests|httpx)\.(?:get|head|post|put|patch|delete)|\baxios(?:\.(?:get|head|post|put|patch|delete|request))?|\bhttps?\.(?:get|request))[^\S\n\r\u2028\u2029]*\([^\S\n\r\u2028\u2029]*)(?:url[^\S\n\r\u2028\u2029]*=[^\S\n\r\u2028\u2029]*)?(?:[bfru]{1,2})?(?:"""|'''|["'`])(?=https?:\/\/)/giu;
const BLANKS = new Set([" ", "\t", "\n", "\r"]);

/** The index after the string literal that `quote` opens at `from`: past its
 *  closing quote, or, for a one-line string, at its line's end. */
function stringEnd(code: string, from: number, quote: string, multiline: boolean): number {
  for (let at = from + quote.length; at < code.length; at += 1) {
    if (code[at] === "\\") at += 1;
    else if (code.startsWith(quote, at)) return at + quote.length;
    else if (!multiline && code[at] === "\n") return at;
  }
  return code.length;
}

/** Where string literals and comments run in code, as [start, end) spans in
 *  order: '...' and "..." strings up to their line's end at most, so a stray
 *  apostrophe hides no more than its line; `...` and triple-quoted strings;
 *  # and // comments that start a line or follow a blank, so the // of a
 *  URL is never one; and block comments. */
function literalSpans(code: string): [number, number][] {
  const spans: [number, number][] = [];
  let at = 0;
  while (at < code.length) {
    const char = code[at];
    const next = code[at + 1];
    let end = -1;
    if (char === "'" || char === '"' || char === "`") {
      const triple = char !== "`" && code.startsWith(char.repeat(3), at);
      end = stringEnd(code, at, triple ? char.repeat(3) : char, triple || char === "`");
    } else if (char === "/" && next === "*") {
      const close = code.indexOf("*/", at + 2);
      end = close < 0 ? code.length : close + 2;
    } else if (
      (char === "#" || (char === "/" && next === "/")) &&
      (at === 0 || BLANKS.has(code[at - 1]))
    ) {
      const newline = code.indexOf("\n", at);
      end = newline < 0 ? code.length : newline;
    }
    if (end < 0) {
      at += 1;
    } else {
      spans.push([at, end]);
      at = end;
    }
  }
  return spans;
}

/** The indices in `code` where a client call's URL argument starts, in order. */
export function clientCallUrlStarts(code: string): number[] {
  const spans = literalSpans(code);
  const starts: number[] = [];
  let span = 0;
  for (const match of code.matchAll(CLIENT_CALL_URL_RE)) {
    while (span < spans.length && spans[span][1] <= match.index) span += 1;
    if (span < spans.length && spans[span][0] <= match.index) continue;
    starts.push(match.index + match[0].length);
  }
  return starts;
}
