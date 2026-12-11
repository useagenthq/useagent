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
  "echo", "printf", "stat", "file", "du", "df", "which", "uname", "whoami", "id",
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

function gitBranchIsList(args: readonly string[]): boolean {
  if (!args.length) return true;
  const hasList = args.some((arg) => arg === "--list" || arg === "-l");
  if (args.some((arg) => ["-d", "-D", "-m", "-M", "-c", "-C", "-f", "--delete", "--move", "--copy",
    "--force", "--edit-description", "--unset-upstream", "--track", "--no-track", "--create-reflog",
    "--no-create-reflog"].includes(arg) || arg.startsWith("--set-upstream-to="))) return false;
  return hasList || args.every((arg) => arg.startsWith("-"));
}

function gitTagIsList(args: readonly string[]): boolean {
  if (!args.length) return false;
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
  if (args.some(isDangerousGitLongOption)) return false;
  if (subcommand === "branch") return gitBranchIsList(args);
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

function programArgumentsAreUnderstood(program: string, words: readonly string[]): boolean {
  const args = words.slice(1);
  if (metadataInvocationIsUnderstood(program, args)) return true;
  if (!ALLOWED_PROGRAMS.has(program)) return false;
  if (program === "printf") return !args.some((arg) => arg === "-v" || /^-v.+/.test(arg));
  if (program === "hostname") return args.length === 0;
  if (program === "find") return !args.some((arg) => FIND_ACTION.test(arg));
  if (program === "diff") return !args.some((arg) => arg === "-o" || /^-o.+/.test(arg) ||
    arg === "--output" || arg.startsWith("--output="));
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
    if (segment.words.length === 1 && segment.words[0] === "env" && segment.plainWords[0]) continue;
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
