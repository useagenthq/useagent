// Which words of a simple command, and whether its stdin, another program
// runs. A shell (sh, bash, zsh and the like) runs the operand after its -c
// option as shell commands, or else, when it is given no script, its stdin. An
// interpreter (node, python and the like) runs the word after -e, -c, --eval
// and the like as code, or else, when it is given no script, its stdin. A
// command runner (ssh, eval, watch, PowerShell, cmd and the like) runs every
// word it is given, and its stdin, as shell commands. Every other word is data.

import type { ShellWord } from "./shell-words";

/** How a program reads text it runs: as shell commands, or as code. */
export type Runner = "shell" | "code";

type Program = "shell" | "interpreter" | "commandRunner";

const SHELL_RE = /^(?:(?:ba|c|da|fi|k|mk|tc|z)?sh|ash)$/u;
const INTERPRETER_RE =
  /^(?:bun|deno|node(?:js)?|perl|php|py|pypy[\d.]*|python[\d.]*|ruby|ts-node|tsx)$/u;
const COMMAND_RUNNER_RE =
  /^(?:cmd|entr|eval|flock|nix-shell|parallel|powershell|pwsh|screen|script|ssh|su|tmux|watch)$/u;
// A word written as a command's name: bare (after at most one backslash) or
// wholly inside one pair of quotes, so quote-joined pieces such as 'cur''l'
// never name one.
const WRITTEN_NAME_RE = /^(?:\\?[^"'\\]+|"[^"]+"|'[^']+')$/u;
const EXE_SUFFIX_RE = /\.exe$/u;
// An interpreter option followed by inline code: -c, -e, -E, -p or -r, alone
// or ending a bundle as in perl -ne, and --eval or --print.
const INLINE_CODE_OPTION_RE = /^(?:-[A-Za-z]*[cepEr]|--eval|--print)$/u;
// The long shell options followed by a value; -o and -O are the short ones.
const SHELL_VALUE_OPTIONS = new Set(["--init-file", "--rcfile"]);

/** The command a word names when written as a name, lowercased and without
 *  its directory or .exe suffix; null for any other word. */
export function writtenName(word: ShellWord, text: string): string | null {
  if (!WRITTEN_NAME_RE.test(text.slice(word.start, word.end))) return null;
  const { value } = word;
  return value
    .slice(Math.max(value.lastIndexOf("/"), value.lastIndexOf("\\")) + 1)
    .toLowerCase()
    .replace(EXE_SUFFIX_RE, "");
}

function programOf(name: string | null): Program | null {
  if (name === null) return null;
  if (SHELL_RE.test(name)) return "shell";
  if (INTERPRETER_RE.test(name)) return "interpreter";
  return COMMAND_RUNNER_RE.test(name) ? "commandRunner" : null;
}

export interface CommandReading {
  /** How each word is run: as shell commands, as code, or not (null). */
  readonly words: readonly (Runner | null)[];
  /** How its stdin is run, or null when it is data. */
  readonly stdin: Runner | null;
  /** The index of the first word naming a program that runs text, or the
   *  word count when none does. */
  readonly firstRunner: number;
}

/** How the programs a command names run its words and its stdin. `names`
 *  holds each word's written name (see writtenName). */
export function commandReading(
  words: readonly ShellWord[],
  names: readonly (string | null)[],
): CommandReading {
  const reading: (Runner | null)[] = [];
  let program: Program | null = null;
  let firstRunner = words.length;
  let stdin: Runner | null = null;
  // How the option just read takes the word after it.
  let next: Runner | "data" | null = null;
  // A shell's state: reading options, after --, given -c, given -s.
  let options = false;
  let operandNext = false;
  let shellCommands = false;
  let readsStdin = false;
  for (const [position, { value }] of words.entries()) {
    const name = names[position];
    const named = programOf(name);
    // How the option before takes this word: a word that reads as an option
    // is never taken for code, as the option before may take no value.
    const taken = next;
    next = null;
    if (taken === "data" || (taken === "code" && !value.startsWith("-"))) {
      reading.push(taken === "data" ? null : "code");
    } else if (named !== null && !(program === "interpreter" && name === "eval")) {
      // A program named in another one's words, as in sudo bash or ssh host
      // python3, runs what follows it.
      program = named;
      firstRunner = Math.min(firstRunner, position);
      stdin = named === "interpreter" ? "code" : "shell";
      options = named === "shell";
      operandNext = false;
      shellCommands = false;
      readsStdin = false;
      reading.push(null);
    } else if (program === "commandRunner") {
      reading.push("shell");
    } else if (program === "interpreter") {
      // Options are read through every word, as one may follow another's
      // value; deno eval takes its code after the subcommand.
      reading.push(null);
      if (name === "eval" || INLINE_CODE_OPTION_RE.test(value)) {
        next = "code";
        stdin = null;
      } else if (!value.startsWith("-")) {
        stdin = null;
      }
    } else if (program === "shell" && options) {
      const isOption = !operandNext && value.length > 1 && (value[0] === "-" || value[0] === "+");
      if (!operandNext && value === "--") {
        operandNext = true;
        reading.push(null);
      } else if (isOption && value.startsWith("--")) {
        if (SHELL_VALUE_OPTIONS.has(value)) next = "data";
        reading.push(null);
      } else if (isOption) {
        const letters = value.slice(1);
        if (letters.includes("c")) shellCommands = true;
        if (letters.includes("s")) readsStdin = true;
        if (letters.includes("o") || letters.includes("O")) next = "data";
        reading.push(null);
      } else {
        // Its first operand: the commands -c gave, else a script, unless -s
        // or - keeps stdin as the commands; the words after are arguments.
        options = false;
        reading.push(shellCommands ? "shell" : null);
        if (shellCommands || !(readsStdin || value === "-")) stdin = null;
      }
    } else {
      reading.push(null);
    }
  }
  if (program === "shell" && shellCommands) stdin = null;
  return { words: reading, stdin, firstRunner };
}
