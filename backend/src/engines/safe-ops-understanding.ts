import { SAFE_OPS_RULES, safeOpsCommandShape } from "./safe-ops";
import { safeOpsProgramMatches } from "./safe-ops-runners";
import { scanSafeOpsCommand } from "./safe-ops-scanner";

const MAX_COMMAND_LENGTH = 64 * 1024;
const MAX_DEPTH = 6;
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;
const LAUNCHERS = new Set([
  ".", "alias", "builtin", "busybox", "caffeinate", "chrt", "command", "csh",
  "dbus-launch", "declare", "doas", "enable", "eval", "expect", "export", "fc",
  "firejail", "flock", "function", "gdb", "hash", "local", "ltrace", "lua",
  "nix-shell", "numactl", "osascript", "parallel", "pkexec", "powershell", "pwsh",
  "readonly", "Rscript", "runuser", "screen", "script", "sg", "shopt",
  "source", "ssh-agent", "strace", "su", "systemd-run", "taskset", "tcsh", "tmux",
  "toybox", "trap", "typeset", "unbuffer", "watch", "xargs",
]);
const FIND_ACTIONS = new Set(["-exec", "-execdir", "-ok", "-okdir"]);
const GIT_GLOBAL_VALUE_OPTIONS = new Set([
  "-C", "--git-dir", "--work-tree", "--namespace", "--attr-source",
]);
const GIT_GLOBAL_FLAGS = new Set([
  "--bare", "--no-pager", "--paginate", "--literal-pathspecs", "--no-literal-pathspecs",
  "--glob-pathspecs", "--noglob-pathspecs", "--icase-pathspecs", "--no-replace-objects",
]);
const basename = (program: string) => program.slice(program.lastIndexOf("/") + 1);

function gitInvocationIsUnderstood(words: readonly string[]): boolean {
  let index = 1;
  while ((words[index] ?? "").startsWith("-")) {
    const option = words[index]!;
    const name = option.split("=", 1)[0]!;
    if (option === "-c" || name === "--config-env" || name === "--exec-path") return false;
    if (GIT_GLOBAL_VALUE_OPTIONS.has(name)) {
      if (!option.includes("=") && !words[index + 1]) return false;
      index += option.includes("=") ? 1 : 2;
      continue;
    }
    if (GIT_GLOBAL_FLAGS.has(name)) { index += 1; continue; }
    return false;
  }
  const subcommand = words[index];
  const args = words.slice(index + 1);
  if (!subcommand) return true;
  if (["filter-branch", "filter-repo", "difftool", "mergetool"].includes(subcommand)) return false;
  if (subcommand === "rebase" && args.some((arg) => arg === "-x" || arg.startsWith("--exec"))) return false;
  if (subcommand === "bisect" && args[0] === "run") return false;
  if (subcommand === "submodule" && args[0] === "foreach") return false;
  return true;
}

function hasCustomArgumentRule(program: string): boolean {
  return SAFE_OPS_RULES.some((candidate) => candidate.argumentSequences &&
    safeOpsProgramMatches(candidate.id, candidate.programs, program));
}

function sedHasScript(args: readonly string[]): boolean {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--") return index + 1 < args.length;
    if (["-e", "-f", "--expression", "--file"].includes(arg) ||
      arg.startsWith("--expression=") || arg.startsWith("--file=") || /^-[^-]*[ef]/.test(arg)) return true;
    if (!arg.startsWith("-")) return true;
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
    const rawProgram = basename(segment.words[0] ?? "");
    if (LAUNCHERS.has(rawProgram)) return false;
    if (rawProgram === "env" && segment.words.slice(1).some((word) => ASSIGNMENT.test(word))) return false;
    const { unwrapped, literal, shell } = safeOpsCommandShape(segment);
    if (unwrapped.unreadable || unwrapped.unsupported || literal.unreadable || literal.unsupported) return false;
    if (unwrapped.bindings || unwrapped.wrappers?.some((wrapper) => LAUNCHERS.has(wrapper))) return false;
    if (unwrapped.nested.some((nested) => !understood(nested, depth + 1))) return false;
    if (!unwrapped.words.length) continue;
    if (unwrapped.unsafeWords[0] || literal.unsafeWords[0]) return false;
    const program = basename(unwrapped.words[0]!);
    const args = unwrapped.words.slice(1);
    if (LAUNCHERS.has(program)) return false;
    if (program === "set" && args.length > 0) return false;
    if (program === "unset" && args.some((arg) => arg === "-f" || /^-[^-]*f/.test(arg))) return false;
    if (program === "ulimit" && args.length > 0) return false;
    if (program === "env" && args.some((arg) => ASSIGNMENT.test(arg))) return false;
    if (program === "find" && args.some((arg) => FIND_ACTIONS.has(arg))) return false;
    if (program === "git" && !gitInvocationIsUnderstood(unwrapped.words)) return false;
    if (program === "sed" && sedHasScript(args)) return false;
    if (hasCustomArgumentRule(program) && unwrapped.unsafeWords.slice(1).some(Boolean)) return false;
    if (shell.unreadable) return false;
    if (shell.command !== undefined && !understood(shell.command, depth + 1)) return false;
  }
  return true;
}

/** True only for bounded shell shapes whose executable structure is literal. */
export function commandIsFullyUnderstood(command: string): boolean {
  return understood(command, 0);
}
