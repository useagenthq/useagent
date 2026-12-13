// Which words of a simple command, and whether its stdin, another program
// runs. A shell (sh, bash, zsh and the like) runs the operand after its -c
// option as shell commands, or else, when it is given no script, its stdin. An
// interpreter (node, python and the like) runs the code given with -e, -c,
// --eval and the like, as the next word or attached as in python -c'...', and
// its stdin is read as code whatever else it is given, as an option's value
// can look like a script. A command runner (ssh, eval, watch, PowerShell, cmd
// and the like) runs every word it is given, and its stdin, as shell commands.
// Every other word is data. A script file is run by the program its #! line
// names, or else the one its name's extension stands for.

import type { ShellWord } from "./shell-words";

/** How a program reads text it runs: as shell commands, or as code. */
export type Runner = "shell" | "code";

type Program = "shell" | "interpreter" | "commandRunner";

const SHELL_RE = /^(?:(?:ba|c|da|fi|k|mk|tc|z)?sh|ash)$/u;
const INTERPRETER_RE =
  /^(?:bun|deno|node(?:js)?|perl|php|py|pypy[\d.]*|python[\d.]*|ruby|ts-node|tsx)$/u;
const COMMAND_RUNNER_RE =
  /^(?:cmd|entr|eval|flock|nix-shell|parallel|powershell|pwsh|runuser|screen|script|ssh|su|tmux|watch)$/u;
// A word written as a command's name: bare (after at most one backslash) or
// wholly inside one pair of quotes, so quote-joined pieces such as 'cur''l'
// never name one.
const WRITTEN_NAME_RE = /^(?:\\?[^"'\\]+|"[^"]+"|'[^']+')$/u;
const EXE_SUFFIX_RE = /\.exe$/u;
// An interpreter option followed by inline code: -c, -e, -E, -p or -r, alone
// or ending a bundle as in perl -ne, and --eval or --print.
const INLINE_CODE_OPTION_RE = /^(?:-[A-Za-z]*[cepEr]|--eval|--print)$/u;
// One of them with its code attached, as in python -c'...' or node --eval=...:
// the code starts after the match.
const ATTACHED_CODE_RE = /^(?:-[A-Za-z]*?[cepEr]|--(?:eval|print)=)(?=[\s\S])/u;
// The long shell options followed by a value; -o and -O are the short ones.
const SHELL_VALUE_OPTIONS = new Set(["--init-file", "--rcfile"]);
// A script's #! line: the program that runs it, and the first word after that
// program's options, the program env runs.
const SHEBANG_RE = /^#![ \t]*(\S+)(?:[ \t]+(?:-\S*[ \t]+)*([^\s-]\S*))?/u;
// Script file name extensions, by how the program that runs one reads it.
const SHELL_SCRIPT_RE = /\.(?:bash|ksh|ps1|sh|zsh)$/iu;
const CODE_SCRIPT_RE = /\.(?:[cm]?[jt]s|[jt]sx|php|pl|py|rb)$/iu;

/** A program's name from its path: lowercased, without its directory or .exe
 *  suffix. */
function programName(path: string): string {
  return path
    .slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1)
    .toLowerCase()
    .replace(EXE_SUFFIX_RE, "");
}

/** The command a word names when written as a name, lowercased and without
 *  its directory or .exe suffix; null for any other word. */
export function writtenName(word: ShellWord, text: string): string | null {
  return WRITTEN_NAME_RE.test(text.slice(word.start, word.end)) ? programName(word.value) : null;
}

/** Where the code starts in a word an interpreter runs as code: after the
 *  option it is attached to, if any. */
export function codeStart(value: string): number {
  return ATTACHED_CODE_RE.exec(value)?.[0].length ?? 0;
}

function programOf(name: string | null): Program | null {
  if (name === null) return null;
  if (SHELL_RE.test(name)) return "shell";
  if (INTERPRETER_RE.test(name)) return "interpreter";
  return COMMAND_RUNNER_RE.test(name) ? "commandRunner" : null;
}

/** How a script written into `files` is run, `script` being its text: by the
 *  program its #! line names, else by the one a file name's extension stands
 *  for; null when that is no shell, interpreter or command runner. */
export function scriptRunner(script: string, files: readonly string[]): Runner | null {
  const shebang = SHEBANG_RE.exec(script);
  if (shebang) {
    const [, path, envPath] = shebang;
    const named = programName(path) === "env" ? envPath : path;
    const program = named === undefined ? null : programOf(programName(named));
    if (program === null) return null;
    return program === "interpreter" ? "code" : "shell";
  }
  for (const file of files) {
    if (SHELL_SCRIPT_RE.test(file)) return "shell";
    if (CODE_SCRIPT_RE.test(file)) return "code";
  }
  return null;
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
      const inline = INLINE_CODE_OPTION_RE.test(value);
      reading.push(!inline && ATTACHED_CODE_RE.test(value) ? "code" : null);
      if (name === "eval" || inline) next = "code";
    } else if (program === "shell" && options) {
      const isOption = !operandNext && value.length > 1 && (value[0] === "-" || value[0] === "+");
      // A lone - ends the options as -- does.
      if (!operandNext && (value === "--" || value === "-")) {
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
