// Shell command text read into simple commands of words, closely enough to
// tell a command's arguments apart: blanks, quotes, $'...' and $"..." strings,
// backslash escapes, continuations, comments, heredocs, and command
// substitutions inside double quotes. Each word keeps the text offset of every
// character of its value, so a caller can go back to where it was written.

/** The command text keeps each backslash-newline continuation as this
 *  character; a shell word runs on across it. */
export const CONTINUATION_MARK = String.fromCharCode(0);

const SHELL_BLANKS = new Set([" ", "\t"]);
// Each ends a word and the simple command it is in. Redirections are among
// them, so a redirect target is never read as an argument.
const SHELL_BREAKS = new Set(["\n", ";", "&", "|", "(", ")", "<", ">", "`"]);
// What a backslash escapes inside double quotes.
const DOUBLE_QUOTE_ESCAPES = new Set(['"', "\\", "$", "`"]);
// The escapes of a $'...' string that stand for one fixed character.
const ANSI_C_ESCAPES = new Map([
  ["a", "\u0007"],
  ["b", "\b"],
  ["e", "\u001b"],
  ["E", "\u001b"],
  ["f", "\f"],
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
  ["v", "\v"],
  ["\\", "\\"],
  ["'", "'"],
  ['"', '"'],
  ["?", "?"],
]);
// Its numeric escapes: octal digits, or hex digits after x, u or U.
const ANSI_C_OCTAL_RE = /[0-7]{1,3}/uy;
const ANSI_C_HEX_RES = new Map([
  ["x", /[\dA-Fa-f]{1,2}/uy],
  ["u", /[\dA-Fa-f]{1,4}/uy],
  ["U", /[\dA-Fa-f]{1,8}/uy],
]);
const LEADING_TABS_RE = /^\t+/u;

/** A shell word: its value once quotes and escapes are removed, the text
 *  offset of each value character, the span of its source in the text read,
 *  and the [start, end) spans of the command substitutions inside its double
 *  quotes. */
export interface ShellWord {
  readonly value: string;
  readonly offsets: readonly number[];
  readonly start: number;
  readonly end: number;
  readonly substitutions: readonly (readonly [number, number])[];
}

export interface ShellText {
  /** Simple commands, each the words up to a separator. */
  readonly commands: readonly (readonly ShellWord[])[];
  /** Heredoc bodies, as [start, end) spans of the text read. */
  readonly bodies: readonly (readonly [number, number])[];
  /** Comments, as [start, end) spans of the text read. */
  readonly comments: readonly (readonly [number, number])[];
}

/** What a $'...' escape stands for, given the string's text after the
 *  backslash, and how many characters of it the escape spans; null when bash
 *  keeps the escape as written. */
function ansiCEscape(after: string): readonly [string, number] | null {
  const letter = after[0];
  const fixed = ANSI_C_ESCAPES.get(letter);
  if (fixed !== undefined) return [fixed, 1];
  if (letter === "c" && after.length > 1) return [String.fromCharCode(after.charCodeAt(1) % 32), 2];
  const hexRe = ANSI_C_HEX_RES.get(letter);
  const digitsRe = hexRe ?? ANSI_C_OCTAL_RE;
  digitsRe.lastIndex = hexRe ? 1 : 0;
  const digits = digitsRe.exec(after)?.[0];
  if (digits === undefined) return null;
  const code = hexRe ? Number.parseInt(digits, 16) : Number.parseInt(digits, 8) % 256;
  const char = code > 0x10ffff ? "�" : String.fromCodePoint(code);
  return [char, hexRe ? digits.length + 1 : digits.length];
}

/** The index of the quote closing single-quoted text that starts at `from`,
 *  or the text's length; in a $'...' string a backslash escapes the next
 *  character. */
function singleQuoteEnd(text: string, from: number, escapes: boolean): number {
  for (let at = from; at < text.length; at += 1) {
    if (text[at] === "'") return at;
    if (escapes && text[at] === "\\") at += 1;
  }
  return text.length;
}

/** The index of the ")" closing a command substitution whose text starts at
 *  `from`, or the text's length when none does. Quotes, escapes and nested
 *  parentheses inside it are followed. */
function substitutionEnd(text: string, from: number): number {
  // What closes each context the scan is in, innermost last: ")" for a
  // substitution or parenthesis, '"' for double quotes.
  const closers = [")"];
  for (let at = from; at < text.length; at += 1) {
    const char = text[at];
    const closer = closers.at(-1);
    if (char === "\\") {
      at += 1;
    } else if (char === closer) {
      closers.pop();
      if (closers.length === 0) return at;
    } else if (char === "$" && text[at + 1] === "(") {
      closers.push(")");
      at += 1;
    } else if (closer === ")") {
      if (char === "(") closers.push(")");
      else if (char === '"') closers.push('"');
      else if (char === "'") at = singleQuoteEnd(text, at + 1, text[at - 1] === "$");
    }
  }
  return text.length;
}

/** Reads shell text into simple commands of words. `offsetOf` maps an index
 *  of `text` to its offset in the command text. */
export function readShell(text: string, offsetOf: (index: number) => number): ShellText {
  const commands: ShellWord[][] = [];
  const bodies: [number, number][] = [];
  const comments: [number, number][] = [];
  const heredocs: { readonly delimiter: string; readonly stripTabs: boolean }[] = [];
  let words: ShellWord[] = [];
  let value = "";
  let offsets: number[] = [];
  let substitutions: [number, number][] = [];
  let start = -1;
  // Set by << or <<-: the next word is a heredoc delimiter, not an argument.
  let delimiterStripsTabs: boolean | null = null;

  // Adds to the word the character at `index`, or the one an escape there
  // stands for.
  const take = (index: number, char = text[index]) => {
    value += char;
    for (let unit = 0; unit < char.length; unit += 1) offsets.push(offsetOf(index));
  };
  const endWord = (end: number) => {
    if (start < 0) return;
    if (delimiterStripsTabs === null) words.push({ value, offsets, start, end, substitutions });
    else heredocs.push({ delimiter: value, stripTabs: delimiterStripsTabs });
    delimiterStripsTabs = null;
    value = "";
    offsets = [];
    substitutions = [];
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
        if ((stripTabs ? line.replace(LEADING_TABS_RE, "") : line) === delimiter) {
          bodyEnd = lineStart;
          break;
        }
      }
      bodies.push([bodyStart, bodyEnd]);
    }
    heredocs.length = 0;
    return at;
  };
  // A line ends at `at`, and with it the word and command in progress; the
  // bodies of the heredocs it opened follow.
  const endLine = (at: number): number => {
    endWord(at);
    endCommand();
    return heredocs.length > 0 ? skipBodies(at + 1) : at + 1;
  };
  // Double-quoted text from `from`, after the opening quote; returns the index
  // after the closing quote. A command substitution inside it is taken whole,
  // its own quotes included, and its span kept on the word.
  const readDoubleQuoted = (from: number): number => {
    let at = from;
    while (at < text.length && text[at] !== '"') {
      if (text[at] === "\\" && DOUBLE_QUOTE_ESCAPES.has(text[at + 1])) {
        take(at + 1);
        at += 2;
      } else if (text.startsWith("$(", at)) {
        const close = substitutionEnd(text, at + 2);
        substitutions.push([at + 2, close]);
        for (const end = Math.min(close + 1, text.length); at < end; at += 1) {
          if (text[at] !== CONTINUATION_MARK) take(at);
        }
      } else {
        if (text[at] !== CONTINUATION_MARK) take(at);
        at += 1;
      }
    }
    return at + 1;
  };
  // A $'...' string from `from`, after the opening quote, taking the character
  // each escape stands for; returns the index after the closing quote. Its end
  // is found first, a backslash pairing with the next character, as bash does.
  const readAnsiC = (from: number): number => {
    const end = singleQuoteEnd(text, from, true);
    let at = from;
    while (at < end) {
      // The longest escape is \U and eight hex digits.
      const escaped =
        text[at] === "\\" ? ansiCEscape(text.slice(at + 1, Math.min(at + 10, end))) : null;
      if (escaped === null) {
        take(at);
        at += 1;
      } else {
        take(at, escaped[0]);
        at += 1 + escaped[1];
      }
    }
    return end + 1;
  };

  let index = 0;
  while (index < text.length) {
    const char = text[index];
    const next = text[index + 1];
    if (char === CONTINUATION_MARK) {
      index += 1;
    } else if (SHELL_BLANKS.has(char)) {
      endWord(index);
      index += 1;
    } else if (char === "#" && start < 0) {
      // A comment runs to the end of its line; a backslash there is its own.
      let end = index;
      while (end < text.length && text[end] !== "\n" && text[end] !== CONTINUATION_MARK) {
        end += 1;
      }
      comments.push([index, end]);
      index = endLine(end);
    } else if (SHELL_BREAKS.has(char)) {
      endWord(index);
      endCommand();
      if (text.startsWith("<<<", index)) {
        index += 3;
      } else if (text.startsWith("<<", index)) {
        delimiterStripsTabs = text[index + 2] === "-";
        index += delimiterStripsTabs ? 3 : 2;
      } else {
        index = char === "\n" ? endLine(index) : index + 1;
      }
    } else if (char === "\\" && next === CONTINUATION_MARK) {
      // An escaped backslash before a newline: the newline ends the line.
      if (start < 0) start = index;
      take(index);
      index = endLine(index + 1);
    } else {
      if (start < 0) start = index;
      if (char === "$" && next === "'") {
        index = readAnsiC(index + 2);
      } else if (char === "$" && next === '"') {
        index = readDoubleQuoted(index + 2);
      } else if (char === "'") {
        const end = singleQuoteEnd(text, index + 1, false);
        for (let at = index + 1; at < end; at += 1) take(at);
        index = end + 1;
      } else if (char === '"') {
        index = readDoubleQuoted(index + 1);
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
  return { commands, bodies, comments };
}
