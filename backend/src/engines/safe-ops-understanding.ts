import { safeOpsCommandShape } from "./safe-ops";
import { scanSafeOpsCommand } from "./safe-ops-scanner";

const MAX_COMMAND_LENGTH = 64 * 1024;
const MAX_DEPTH = 6;
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;
// Git is not on the list: repository config (core.fsmonitor, gpg.program with
// log.showSignature, diff.external, textconv drivers, core.pager) can make even
// a listing Git command run a program. Nor are mkdir and touch: a folder or empty
// file inside a Git directory changes the repository, and a path's spelling
// cannot show where it lands (a symlink or the working directory can lead there).
const ALLOWED_PROGRAMS = new Set([
  "ls", "pwd", "cat", "head", "tail", "wc", "grep", "egrep", "fgrep",
  "echo", "printf", "stat", "du", "df", "which", "uname", "whoami", "id",
  "hostname", "printenv", "true", "false", "test", "[", "sleep",
  "realpath", "readlink", "dirname", "basename", "comm", "cmp", "diff", "jq", "find",
]);
const FIND_ACTION = /^(?:-delete|-exec|-execdir|-ok|-okdir|-fls|-fprint.*)$/;
/** A printf `%n` conversion with any flags, width, precision or length (Bash's
 *  `#'-+ 0`, `*`, digits, `.`, `hjlLtz`): Bash assigns the count printed so far
 *  to the variable its argument names, as `printf -v` does. */
const PRINTF_ASSIGNMENT = /%[-+ #0'*.\d]*[hjlLtz]*n/;
const basename = (program: string) => program.slice(program.lastIndexOf("/") + 1);

function programArgumentsAreUnderstood(program: string, words: readonly string[]): boolean {
  const args = words.slice(1);
  if (!ALLOWED_PROGRAMS.has(program)) return false;
  if (program === "printf") {
    return !args.some((arg) => arg === "-v" || /^-v.+/.test(arg) || PRINTF_ASSIGNMENT.test(arg));
  }
  if (program === "hostname") return args.length === 0;
  // Bash evaluates an array subscript in a `-v` operand, so `test -v 'a[PATH=0]'`
  // assigns a variable and `test -v 'a[$(cmd)]'` runs a command.
  if (program === "test" || program === "[") return !args.includes("-v");
  if (program === "find") return !args.some((arg) => FIND_ACTION.test(arg));
  // diff's `-l` (also inside an option cluster) and `--paginate` run its output through `pr`.
  if (program === "diff") return !args.some((arg) => arg === "-o" || /^-o.+/.test(arg) ||
    arg === "--output" || arg.startsWith("--output=") || /^-[^-]*l/.test(arg) || arg.startsWith("--pag"));
  return true;
}

/** Bash opens `/dev/tcp/HOST/PORT` and `/dev/udp/HOST/PORT` redirect targets as
 * network sockets, matching the target after expansion, so input is read
 * automatically only from the null device or a plain, unquoted path outside /dev
 * that no tilde expansion can move (`~+` is the working directory). */
function inputTargetIsPlainFile(target: string, plain: boolean): boolean {
  return target === "/dev/null" || (plain && !target.startsWith("/dev/") && !target.startsWith("~"));
}

function redirectsAreUnderstood(
  words: readonly string[],
  operatorWords: readonly boolean[],
  plainWords: readonly boolean[],
): boolean {
  const fileOperators = new Set([">", ">>", ">|", "&>", "&>>", "<>"]);
  const fdOperators = new Set([">&", "<&"]);
  for (let index = 0; index < words.length - 1; index += 1) {
    if (!operatorWords[index]) continue;
    const operator = words[index]!;
    const target = words[index + 1]!;
    if (fileOperators.has(operator) && target !== "/dev/null") return false;
    if (fdOperators.has(operator) && target !== "-" && !/^\d+$/.test(target)) return false;
    if (operator === "<" && !inputTargetIsPlainFile(target, plainWords[index + 1] === true)) return false;
  }
  return true;
}

function understood(command: string, depth: number): boolean {
  if (command.length > MAX_COMMAND_LENGTH || depth > MAX_DEPTH) return false;
  const parsed = scanSafeOpsCommand(command);
  if (parsed.malformed || parsed.unsupported) return false;
  if (parsed.nested.some((nested) => !understood(nested, depth + 1))) return false;
  for (const segment of parsed.commands) {
    if (segment.expansionWords.some(Boolean) || segment.unsafeWords.some(Boolean) ||
      ASSIGNMENT.test(segment.words[0] ?? "")) return false;
    if (!redirectsAreUnderstood(segment.words, segment.operatorWords, segment.plainWords)) return false;
    if (segment.words.length === 1 && segment.words[0] === "env" && segment.plainWords[0]) continue;
    const { unwrapped, literal, shell } = safeOpsCommandShape(segment);
    if (unwrapped.unreadable || unwrapped.unsupported || literal.unreadable || literal.unsupported) return false;
    // A coprocess runs in the background and binds COPROC, COPROC_PID and two pipes.
    if (unwrapped.bindings || unwrapped.wrappers?.length || unwrapped.coprocess) return false;
    if (unwrapped.nested.some((nested) => !understood(nested, depth + 1))) return false;
    if (!unwrapped.words.length || unwrapped.unsafeWords[0] || literal.unsafeWords[0]) return false;
    const programWord = unwrapped.words[0]!;
    if (programWord.includes("/")) return false;
    const program = basename(programWord);
    if (!programArgumentsAreUnderstood(program, unwrapped.words)) return false;
    if (shell.unreadable || shell.command !== undefined || shell.script !== undefined) return false;
  }
  return true;
}

/** True only for literal commands in the closed, argument-checked program table. */
export function commandIsFullyUnderstood(command: string): boolean {
  return understood(command, 0);
}
