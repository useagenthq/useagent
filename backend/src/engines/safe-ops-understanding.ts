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
  "ls", "pwd", "cd", "cat", "head", "tail", "wc", "grep", "egrep", "fgrep", "rg",
  "echo", "printf", "stat", "file", "du", "df", "which", "date", "uname", "whoami",
  "id", "hostname", "printenv", "sort", "uniq", "cut", "tr", "diff", "cmp", "comm",
  "jq", "tree", "realpath", "readlink", "dirname", "basename", "true", "false", "test",
  "[", "sleep", "mkdir", "touch", "cp", "mv", "ln", "find", "sed", "git",
]);
const REJECTED_WRAPPERS = new Set([
  "builtin", "busybox", "chroot", "command", "doas", "ionice", "setsid", "stdbuf", "xargs",
]);
const FIND_ACTION = /^(?:-delete|-exec|-execdir|-ok|-okdir|-fls|-fprint.*)$/;
const GIT_COMMANDS = new Set([
  "status", "log", "diff", "show", "branch", "add", "commit", "rev-parse", "ls-files",
  "grep", "blame", "remote", "tag", "stash", "describe", "shortlog",
]);
const basename = (program: string) => program.slice(program.lastIndexOf("/") + 1);

function gitBranchIsList(args: readonly string[]): boolean {
  if (!args.length) return true;
  const hasList = args.some((arg) => arg === "--list" || arg === "-l");
  if (args.some((arg) => ["-d", "-D", "-m", "-M", "-c", "-C", "-f", "--delete", "--move", "--copy",
    "--force", "--edit-description", "--unset-upstream", "--track", "--no-track", "--create-reflog",
    "--no-create-reflog"].includes(arg) || arg.startsWith("--set-upstream-to="))) return false;
  return hasList || args.every((arg) => arg.startsWith("-"));
}

function gitTagIsList(args: readonly string[]): boolean {
  if (!args.length) return true;
  const hasList = args.some((arg) => arg === "--list" || arg === "-l");
  const writes = new Set(["-d", "-a", "-s", "-u", "-m", "-F", "-f", "--delete", "--annotate",
    "--sign", "--local-user", "--message", "--file", "--force"]);
  return hasList && !args.some((arg) => writes.has(arg) || [...writes].some((option) => arg.startsWith(`${option}=`)));
}

function gitInvocationIsUnderstood(words: readonly string[]): boolean {
  let index = 1;
  while ((words[index] ?? "").startsWith("-")) {
    const option = words[index]!;
    if (option === "--no-pager") { index += 1; continue; }
    if (option === "-C") {
      if (!words[index + 1]) return false;
      index += 2;
      continue;
    }
    return false;
  }
  const subcommand = words[index];
  const args = words.slice(index + 1);
  if (!subcommand || !GIT_COMMANDS.has(subcommand)) return false;
  if (["diff", "log", "show"].includes(subcommand) &&
    args.some((arg) => arg === "--ext-diff" || arg === "--textconv")) return false;
  if (subcommand === "grep" &&
    args.some((arg) => arg === "-O" || arg.startsWith("--open-files-in-pager"))) return false;
  if (subcommand === "branch") return gitBranchIsList(args);
  if (subcommand === "commit") return args.length === 2 && args[0] === "-m";
  if (subcommand === "remote") return args.length === 0 || (args.length === 1 && args[0] === "-v");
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

function programArgumentsAreUnderstood(program: string, words: readonly string[]): boolean {
  const args = words.slice(1);
  if (metadataInvocationIsUnderstood(program, args)) return true;
  if (!ALLOWED_PROGRAMS.has(program)) return false;
  if (program === "printf") return !args.some((arg) => arg === "-v" || /^-v.+/.test(arg));
  if (program === "rg") return !args.some((arg) => arg === "--pre" || arg.startsWith("--pre="));
  if (program === "sort") {
    return !args.some((arg) => arg === "-o" || /^-o.+/.test(arg) ||
      arg === "--output" || arg.startsWith("--output=") ||
      arg === "--compress-program" || arg.startsWith("--compress-program="));
  }
  if (program === "find") return !args.some((arg) => FIND_ACTION.test(arg));
  if (program === "sed") return args.length === 1 && ["--help", "--version"].includes(args[0]!);
  if (program === "git") return gitInvocationIsUnderstood(words);
  return true;
}

function sudoOptionsAreUnderstood(words: readonly string[]): boolean {
  const sudoAt = words.findIndex((word) => basename(word) === "sudo");
  if (sudoAt < 0) return true;
  const valueOptions = new Set(["-C", "-D", "-R", "-T", "-U", "-a", "-c", "-g", "-h", "-p", "-r", "-t", "-u"]);
  for (let index = sudoAt + 1; index < words.length; index += 1) {
    const word = words[index]!;
    const shortTakesValue = /^[CDRTUacghprtu]/.test(word.slice(1));
    if (["-s", "-i", "-e", "--shell", "--login", "--edit"].includes(word) ||
      (word.startsWith("-") && !word.startsWith("--") && !shortTakesValue && /[sie]/.test(word.slice(1)))) return false;
    if (word === "--") return index + 1 < words.length;
    if (!word.startsWith("-")) return true;
    if (valueOptions.has(word)) index += 1;
  }
  return false;
}

function understood(command: string, depth: number): boolean {
  if (command.length > MAX_COMMAND_LENGTH || depth > MAX_DEPTH) return false;
  const parsed = scanSafeOpsCommand(command);
  if (parsed.malformed || parsed.unsupported) return false;
  if (parsed.nested.some((nested) => !understood(nested, depth + 1))) return false;
  for (const segment of parsed.commands) {
    if (segment.expansionWords.some(Boolean) || ASSIGNMENT.test(segment.words[0] ?? "")) return false;
    if (!sudoOptionsAreUnderstood(segment.words)) return false;
    const { unwrapped, literal, shell } = safeOpsCommandShape(segment);
    if (unwrapped.unreadable || unwrapped.unsupported || literal.unreadable || literal.unsupported) return false;
    if (unwrapped.bindings || unwrapped.wrappers?.some((wrapper) => REJECTED_WRAPPERS.has(wrapper))) return false;
    if (unwrapped.nested.some((nested) => !understood(nested, depth + 1))) return false;
    if (!unwrapped.words.length || unwrapped.unsafeWords[0] || literal.unsafeWords[0]) return false;
    const program = basename(unwrapped.words[0]!);
    if (!programArgumentsAreUnderstood(program, unwrapped.words)) return false;
    if (shell.unreadable || shell.command !== undefined || shell.script !== undefined) return false;
  }
  return true;
}

/** True only for literal commands in the closed, argument-checked program table. */
export function commandIsFullyUnderstood(command: string): boolean {
  return understood(command, 0);
}
