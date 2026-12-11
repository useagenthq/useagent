import {
  safeOpsRunnerInvocationMatches,
  safeOpsRunnerProgramMatches,
} from "./safe-ops-runners";
import { safeOpsCommandShape } from "./safe-ops";
import { scanSafeOpsCommand } from "./safe-ops-scanner";

const MAX_COMMAND_LENGTH = 64 * 1024;
const MAX_DEPTH = 6;
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;
const ALLOWED_PROGRAMS = new Set([
  "ls", "pwd", "cd", "cat", "head", "tail", "wc", "grep", "egrep", "fgrep",
  "echo", "printf", "stat", "du", "df", "which", "uname", "whoami", "id",
  "hostname", "printenv", "true", "false", "test", "[", "sleep", "mkdir", "touch",
  "realpath", "readlink", "dirname", "basename", "comm", "cmp", "diff", "jq", "find", "git",
]);
const REJECTED_WRAPPERS = new Set([
  "builtin", "busybox", "chroot", "command", "doas", "ionice", "setsid", "stdbuf", "xargs",
]);
const FIND_ACTION = /^(?:-delete|-exec|-execdir|-ok|-okdir|-fls|-fprint.*)$/;
const GIT_COMMANDS = new Set([
  "status", "log", "diff", "show", "branch", "rev-parse", "ls-files", "blame", "remote",
  "tag", "stash", "describe", "shortlog",
]);
const GIT_DANGEROUS_LONG_OPTIONS = [
  "output", "ext-diff", "textconv", "open-files-in-pager", "exec", "upload-pack",
];
const basename = (program: string) => program.slice(program.lastIndexOf("/") + 1);

function isDangerousGitLongOption(arg: string): boolean {
  if (!arg.startsWith("--")) return false;
  const name = arg.slice(2).split("=", 1)[0]!;
  return name.length > 0 && GIT_DANGEROUS_LONG_OPTIONS.some((dangerous) => dangerous.startsWith(name));
}

function gitBranchIsList(args: readonly string[], unsafeArgs: readonly boolean[]): boolean {
  if (!args.length) return true;
  const flags = new Set([
    "--list", "-l", "-a", "--all", "-r", "--remotes", "-v", "-vv", "--verbose",
    "--show-current", "--no-color", "--merged", "--no-merged",
  ]);
  let hasList = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--contains") {
      const value = args[index + 1];
      if (!value || value.startsWith("-") || unsafeArgs[index + 1]) return false;
      index += 1;
      continue;
    }
    if (flags.has(arg)) {
      if (arg === "--list" || arg === "-l") hasList = true;
      continue;
    }
    if (arg.startsWith("-") || !hasList || unsafeArgs[index]) return false;
  }
  return true;
}

function gitTagIsList(args: readonly string[]): boolean {
  if (!args.length) return false;
  const hasList = args.some((arg) => arg === "--list" || arg === "-l");
  const writes = new Set(["-d", "-a", "-s", "-u", "-m", "-F", "-f", "--delete", "--annotate",
    "--sign", "--local-user", "--message", "--file", "--force"]);
  return hasList && !args.some((arg) => writes.has(arg) || [...writes].some((option) => arg.startsWith(`${option}=`)));
}

function gitInvocationIsUnderstood(words: readonly string[], unsafeWords: readonly boolean[]): boolean {
  let index = 1;
  while ((words[index] ?? "").startsWith("-")) {
    const option = words[index]!;
    if (option === "--no-pager") { index += 1; continue; }
    return false;
  }
  const subcommand = words[index];
  const args = words.slice(index + 1);
  if (!subcommand || !GIT_COMMANDS.has(subcommand)) return false;
  if (args.some(isDangerousGitLongOption)) return false;
  if (subcommand === "branch") return gitBranchIsList(args, unsafeWords.slice(index + 1));
  if (subcommand === "remote") return args.length === 1 && args[0] === "-v";
  if (subcommand === "tag") return gitTagIsList(args);
  if (subcommand === "stash") return args.length === 1 && args[0] === "list";
  return true;
}

function metadataInvocationIsUnderstood(program: string, args: readonly string[]): boolean {
  for (const ruleId of ["execute.interpreter", "execute.task-runner"] as const) {
    if (safeOpsRunnerProgramMatches(ruleId, program)) {
      return !safeOpsRunnerInvocationMatches(ruleId, program, args);
    }
  }
  return false;
}

function programArgumentsAreUnderstood(
  program: string,
  words: readonly string[],
  unsafeWords: readonly boolean[],
): boolean {
  const args = words.slice(1);
  if (metadataInvocationIsUnderstood(program, args)) return true;
  if (!ALLOWED_PROGRAMS.has(program)) return false;
  if (program === "printf") return !args.some((arg) => arg === "-v" || /^-v.+/.test(arg));
  if (program === "hostname") return args.length === 0;
  if (program === "find") return !args.some((arg) => FIND_ACTION.test(arg));
  if (program === "diff") return !args.some((arg) => arg === "-o" || /^-o.+/.test(arg) ||
    arg === "--output" || arg.startsWith("--output="));
  if (program === "git") return gitInvocationIsUnderstood(words, unsafeWords);
  return true;
}

function redirectsAreUnderstood(words: readonly string[], operatorWords: readonly boolean[]): boolean {
  const fileOperators = new Set([">", ">>", ">|", "&>", "&>>", "<>"]);
  const fdOperators = new Set([">&", "<&"]);
  for (let index = 0; index < words.length - 1; index += 1) {
    if (!operatorWords[index]) continue;
    const operator = words[index]!;
    const target = words[index + 1]!;
    if (fileOperators.has(operator) && target !== "/dev/null") return false;
    if (fdOperators.has(operator) && target !== "-" && !/^\d+$/.test(target)) return false;
  }
  return true;
}

function understood(command: string, depth: number): boolean {
  if (command.length > MAX_COMMAND_LENGTH || depth > MAX_DEPTH) return false;
  const parsed = scanSafeOpsCommand(command);
  if (parsed.malformed || parsed.unsupported) return false;
  if (parsed.nested.some((nested) => !understood(nested, depth + 1))) return false;
  let hasCd = false;
  let hasGit = false;
  for (const segment of parsed.commands) {
    if (segment.expansionWords.some(Boolean) || ASSIGNMENT.test(segment.words[0] ?? "")) return false;
    if (!redirectsAreUnderstood(segment.words, segment.operatorWords)) return false;
    if (segment.words.length === 1 && segment.words[0] === "env" && segment.plainWords[0]) continue;
    const { unwrapped, literal, shell } = safeOpsCommandShape(segment);
    if (unwrapped.unreadable || unwrapped.unsupported || literal.unreadable || literal.unsupported) return false;
    if (unwrapped.bindings || unwrapped.wrappers?.some((wrapper) =>
      wrapper === "sudo" || REJECTED_WRAPPERS.has(wrapper))) return false;
    if (unwrapped.nested.some((nested) => !understood(nested, depth + 1))) return false;
    if (!unwrapped.words.length || unwrapped.unsafeWords[0] || literal.unsafeWords[0]) return false;
    const programWord = unwrapped.words[0]!;
    if (programWord.includes("/")) return false;
    const program = basename(programWord);
    hasCd ||= program === "cd";
    hasGit ||= program === "git";
    if (hasCd && hasGit) return false;
    if (!programArgumentsAreUnderstood(program, unwrapped.words, unwrapped.unsafeWords)) return false;
    if (shell.unreadable || shell.command !== undefined || shell.script !== undefined) return false;
  }
  return true;
}

/** True only for literal commands in the closed, argument-checked program table. */
export function commandIsFullyUnderstood(command: string): boolean {
  return understood(command, 0);
}
