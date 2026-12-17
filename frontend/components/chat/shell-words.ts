// Shell command text read into simple commands, closely enough to tell what
// each command is given: its words, its redirection targets (and which of them
// its output is written into), the heredoc bodies and here-strings it reads,
// and whether its output is piped on.
// Blanks, quotes, $'...' and $"..." strings, backslash escapes, continuations
// and comments are followed, and each expansion is taken whole into its word:
// ${...}, $(...), <(...), >(...) and backticks, the span of each command
// substitution kept, one inside ${...} too, so a caller can read it again. A
// parenthesis opened inside a command, as a PowerShell (expression) is, is
// taken the same way as $(...). Each word keeps the text offset of every
// character of its value, so a caller can go back to where it was written.

/** The command text keeps each backslash-newline continuation as this
 *  character; a shell word runs on across it. */
export const CONTINUATION_MARK = String.fromCharCode(0);
const REPLACEMENT_CHARACTER = String.fromCharCode(0xfffd);

const SHELL_BLANKS = new Set([" ", "\t"]);
// Each ends a word and the simple command it is in.
const COMMAND_BREAKS = new Set(["\n", ";", "&", "|", "(", ")"]);
// What a backslash escapes inside double quotes.
const DOUBLE_QUOTE_ESCAPES = new Set(['"', "\\", "$", "`"]);
// A redirection operator, read from its first < or >.
const REDIRECTION_RE = /<<<|<<-|<<|<>|<&|>>|>&|>\||[<>]/uy;
// The operators that write a descriptor, the output when none is written, into
// a file.
const OUTPUT_OPERATORS = new Set([">", ">>", ">|"]);
// Digits written right before a redirection operator name its descriptor.
const DESCRIPTOR_RE = /^\d+$/u;
const LEADING_TABS_RE = /^\t+/u;
// The escapes of a $'...' string that stand for one fixed character.
const ANSI_C_ESCAPES = new Map([
  ["a", String.fromCharCode(7)],
  ["b", "\b"],
  ["e", String.fromCharCode(27)],
  ["E", String.fromCharCode(27)],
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

/** A shell word: its value once quotes and escapes are removed, the text
 *  offset of each value character, the span of its source in the text read,
 *  and the [start, end) spans of the command substitutions in it. */
export interface ShellWord {
  readonly value: string;
  readonly offsets: readonly number[];
  readonly start: number;
  readonly end: number;
  readonly substitutions: readonly (readonly [number, number])[];
}

/** A heredoc body, as a [start, end) span of the text read, and the spans of
 *  the command substitutions the shell runs in it: none when its delimiter is
 *  quoted, as the body is then literal. */
export interface ShellHeredoc {
  readonly body: readonly [number, number];
  readonly substitutions: readonly (readonly [number, number])[];
}

/** A simple command: its words (name and arguments), the words its
 *  redirections write to or read from, and of those the files its output is
 *  written into, what it reads on stdin from the text itself (heredocs and
 *  here-strings), and whether its output is piped into the next command. */
export interface ShellCommand {
  readonly words: readonly ShellWord[];
  readonly targets: readonly ShellWord[];
  readonly outputs: readonly ShellWord[];
  readonly heredocs: readonly ShellHeredoc[];
  readonly hereStrings: readonly ShellWord[];
  readonly piped: boolean;
}

interface CommandInProgress {
  readonly words: ShellWord[];
  readonly targets: ShellWord[];
  readonly outputs: ShellWord[];
  readonly heredocs: ShellHeredoc[];
  readonly hereStrings: ShellWord[];
  piped: boolean;
}

/** What the next word is to the command it is in. */
type WordRole = "argument" | "target" | "output" | "hereString" | "heredoc" | "tabbedHeredoc";
const OPERATOR_ROLES = new Map<string, WordRole>([
  ["<<", "heredoc"],
  ["<<-", "tabbedHeredoc"],
  ["<<<", "hereString"],
]);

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
  const char = code > 0x10ffff ? REPLACEMENT_CHARACTER : String.fromCodePoint(code);
  return [char, hexRe ? digits.length + 1 : digits.length];
}

/** The index of the `quote` closing quoted text that starts at `from`, or `to`
 *  (the text's length unless given) when none does before it; with `escapes`,
 *  as in a $'...' string or a backtick substitution, a backslash escapes the
 *  next character. */
function closingQuote(
  text: string,
  from: number,
  quote: string,
  escapes: boolean,
  to = text.length,
): number {
  for (let at = from; at < to; at += 1) {
    if (text[at] === quote) return at;
    if (escapes && text[at] === "\\") at += 1;
  }
  return to;
}

/** The index of the character closing an expansion whose text starts at
 *  `from`: ")" for a command substitution, "}" for a parameter expansion; `to`
 *  (the text's length unless given) when none does before it. Quotes, escapes,
 *  comments and nested expansions, parentheses and braces inside it are
 *  followed. */
function expansionEnd(text: string, from: number, closer: ")" | "}", to = text.length): number {
  // What closes each context the scan is in, innermost last: ")" or "}" for
  // an expansion or a nested parenthesis or brace, '"' for double quotes.
  const closers: string[] = [closer];
  for (let at = from; at < to; at += 1) {
    const char = text[at];
    const next = text[at + 1];
    const inner = closers.at(-1);
    if (char === "\\") {
      at += 1;
    } else if (char === inner) {
      closers.pop();
      if (closers.length === 0) return at;
    } else if (char === "$" && (next === "(" || next === "{")) {
      closers.push(next === "(" ? ")" : "}");
      at += 1;
    } else if (inner !== '"') {
      if (char === '"') closers.push('"');
      else if (char === "'") at = closingQuote(text, at + 1, "'", text[at - 1] === "$", to);
      else if (char === "(" && inner === ")") closers.push(")");
      else if (char === "{" && inner === "}") closers.push("}");
      else if (
        char === "#" &&
        inner === ")" &&
        (SHELL_BLANKS.has(text[at - 1]) || COMMAND_BREAKS.has(text[at - 1]))
      ) {
        // A # starting a word in the commands starts a comment, which runs to
        // its line's end, any ")" in it too.
        while (at + 1 < to && text[at + 1] !== "\n" && text[at + 1] !== CONTINUATION_MARK) {
          at += 1;
        }
      }
    }
  }
  return to;
}

/** The spans of the command substitutions the shell runs in the [from, to)
 *  text of a heredoc body whose delimiter is unquoted, or of a ${...}
 *  expansion: a backslash escapes the next character, and only in an
 *  expansion outside double quotes, `quoted` false, does a '...' string keep
 *  them literal. Each is looked for inside [from, to) alone, so reading many
 *  bodies stays linear. */
function nestedSubstitutions(
  text: string,
  from: number,
  to: number,
  quoted: boolean,
): [number, number][] {
  const spans: [number, number][] = [];
  let doubleQuoted = quoted;
  for (let at = from; at < to; at += 1) {
    const char = text[at];
    const next = text[at + 1];
    if (char === "\\") {
      at += 1;
    } else if (char === '"' && !quoted) {
      doubleQuoted = !doubleQuoted;
    } else if (char === "'" && !doubleQuoted) {
      at = closingQuote(text, at + 1, "'", false, to);
    } else if (char === "$" && next === "(") {
      const close = expansionEnd(text, at + 2, ")", to);
      spans.push([at + 2, close]);
      at = close;
    } else if (char === "`") {
      const close = closingQuote(text, at + 1, "`", true, to);
      spans.push([at + 1, close]);
      at = close;
    }
  }
  return spans;
}

/** Reads shell text into simple commands. `offsetOf` maps an index of `text`
 *  to its offset in the command text. */
export function readShell(text: string, offsetOf: (index: number) => number): ShellCommand[] {
  const newCommand = (): CommandInProgress => ({
    words: [],
    targets: [],
    outputs: [],
    heredocs: [],
    hereStrings: [],
    piped: false,
  });
  const commands: CommandInProgress[] = [];
  // Heredocs opened on the current line; their bodies follow it.
  const opened: {
    readonly delimiter: string;
    readonly stripTabs: boolean;
    readonly expands: boolean;
    readonly command: CommandInProgress;
  }[] = [];
  let command = newCommand();
  let role: WordRole = "argument";
  let value = "";
  let offsets: number[] = [];
  let substitutions: [number, number][] = [];
  let start = -1;

  // Adds to the word the character at `index`, or the one an escape there
  // stands for.
  const take = (index: number, char = text[index]) => {
    value += char;
    for (let unit = 0; unit < char.length; unit += 1) offsets.push(offsetOf(index));
  };
  const dropWord = () => {
    value = "";
    offsets = [];
    substitutions = [];
    start = -1;
  };
  const endWord = (end: number) => {
    if (start < 0) return;
    const word: ShellWord = { value, offsets, start, end, substitutions };
    if (role === "argument") command.words.push(word);
    else if (role === "target" || role === "output") {
      command.targets.push(word);
      if (role === "output") command.outputs.push(word);
    } else if (role === "hereString") command.hereStrings.push(word);
    else {
      // Any quoting in the delimiter leaves the body literal; a continuation
      // inside it does not.
      const expands = text.slice(start, end).replaceAll(CONTINUATION_MARK, "") === value;
      opened.push({ delimiter: value, stripTabs: role === "tabbedHeredoc", expands, command });
    }
    role = "argument";
    dropWord();
  };
  const endCommand = () => {
    const { words, targets, hereStrings } = command;
    if (words.length + targets.length + hereStrings.length > 0) commands.push(command);
    command = newCommand();
    role = "argument";
  };
  // The bodies of the heredocs opened on a line follow it in order, each up to
  // a line holding only its delimiter (after leading tabs, for <<-).
  const skipBodies = (from: number): number => {
    let at = from;
    for (const { delimiter, stripTabs, expands, command: reader } of opened) {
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
      reader.heredocs.push({
        body: [bodyStart, bodyEnd],
        // Quotes in the body are literal, as inside double quotes.
        substitutions: expands ? nestedSubstitutions(text, bodyStart, bodyEnd, true) : [],
      });
    }
    opened.length = 0;
    return at;
  };
  // A line ends at `at`, and with it the word and command in progress; the
  // bodies of the heredocs it opened follow.
  const endLine = (at: number): number => {
    endWord(at);
    endCommand();
    return opened.length > 0 ? skipBodies(at + 1) : at + 1;
  };
  // Takes the text from `from` through `last`, continuation marks aside, and
  // returns the index after it.
  const takeThrough = (from: number, last: number): number => {
    const stop = Math.min(last + 1, text.length);
    for (let at = from; at < stop; at += 1) {
      if (text[at] !== CONTINUATION_MARK) take(at);
    }
    return stop;
  };
  // Takes a command substitution written from `from` and closed at `close`,
  // its body starting at `bodyStart`, and keeps the body's span.
  const takeSubstitution = (from: number, bodyStart: number, close: number): number => {
    substitutions.push([bodyStart, close]);
    return takeThrough(from, close);
  };
  // Takes a ${...} expansion written from `from`, keeping the spans of the
  // command substitutions in it.
  const takeParameterExpansion = (from: number, quoted: boolean): number => {
    const close = expansionEnd(text, from + 2, "}");
    for (const span of nestedSubstitutions(text, from + 2, close, quoted)) substitutions.push(span);
    return takeThrough(from, close);
  };
  // Double-quoted text from `from`, after the opening quote; returns the index
  // after the closing quote. An expansion inside it is taken whole, its own
  // quotes included.
  const readDoubleQuoted = (from: number): number => {
    let at = from;
    while (at < text.length && text[at] !== '"') {
      const char = text[at];
      const next = text[at + 1];
      if (char === "\\" && DOUBLE_QUOTE_ESCAPES.has(next)) {
        take(at + 1);
        at += 2;
      } else if (char === "$" && next === "(") {
        at = takeSubstitution(at, at + 2, expansionEnd(text, at + 2, ")"));
      } else if (char === "$" && next === "{") {
        at = takeParameterExpansion(at, true);
      } else if (char === "`") {
        at = takeSubstitution(at, at + 1, closingQuote(text, at + 1, "`", true));
      } else {
        at = takeThrough(at, at);
      }
    }
    return at + 1;
  };
  // A $'...' string from `from`, after the opening quote, taking the character
  // each escape stands for; returns the index after the closing quote. Its end
  // is found first, a backslash pairing with the next character, as bash does.
  const readAnsiC = (from: number): number => {
    const end = closingQuote(text, from, "'", true);
    let at = from;
    while (at < end) {
      // The longest escape is \U and eight hex digits.
      const escaped =
        text[at] === "\\" ? ansiCEscape(text.slice(at + 1, Math.min(at + 10, end))) : null;
      // Bash ends the string's value at a NUL character.
      if (escaped?.[0] === CONTINUATION_MARK) break;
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
      index = endLine(end);
    } else if ((char === "<" || char === ">") && next !== "(") {
      const descriptor = start >= 0 && DESCRIPTOR_RE.test(value) ? Number(value) : null;
      if (descriptor !== null) dropWord();
      else endWord(index);
      REDIRECTION_RE.lastIndex = index;
      const operator = REDIRECTION_RE.exec(text)?.[0] ?? char;
      const output = OUTPUT_OPERATORS.has(operator) && (descriptor ?? 1) === 1;
      role = OPERATOR_ROLES.get(operator) ?? (output ? "output" : "target");
      index += operator.length;
    } else if (char === "&" && next === ">") {
      // &> and &>> send both outputs to the next word.
      endWord(index);
      role = "output";
      index += text[index + 2] === ">" ? 3 : 2;
    } else if (char === "(" && (start >= 0 || command.words.length > 0)) {
      // A parenthesis inside a command, as in a PowerShell (expression), an
      // array or a function's name(), is taken like $(...) into the word.
      if (start < 0) start = index;
      index = takeSubstitution(index, index + 1, expansionEnd(text, index + 1, ")"));
    } else if (COMMAND_BREAKS.has(char)) {
      endWord(index);
      // A pipe, not ||, sends this command's output, or a subshell's just
      // ended, into the next command.
      const pipe = char === "|" && next !== "|";
      if (pipe) (command.words.length > 0 ? command : (commands.at(-1) ?? command)).piped = true;
      endCommand();
      if (char === "\n") index = endLine(index);
      else index += char === "|" && !pipe ? 2 : 1;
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
      } else if (char === "$" && next === "{") {
        index = takeParameterExpansion(index, false);
      } else if (next === "(" && (char === "$" || char === "<" || char === ">")) {
        index = takeSubstitution(index, index + 2, expansionEnd(text, index + 2, ")"));
      } else if (char === "`") {
        index = takeSubstitution(index, index + 1, closingQuote(text, index + 1, "`", true));
      } else if (char === "'") {
        const end = closingQuote(text, index + 1, "'", false);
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
  return commands;
}
