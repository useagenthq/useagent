// Focused shell and privilege-wrapper command-string recognition for safe operations.

export const SAFE_OPS_SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "mksh", "fish"]);

interface RedirectTarget {
  readonly operator: string;
  readonly target: string;
}

export interface ShellInvocation {
  readonly command?: string;
  readonly script?: string;
  readonly unreadable?: boolean;
}

const basename = (program: string): string => program.slice(program.lastIndexOf("/") + 1);

function commandText(words: readonly string[]): string {
  return words.map((word) => /\s/.test(word) ? JSON.stringify(word) : word).join(" ");
}

function privilegeCommand(program: string, args: readonly string[]): ShellInvocation {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "-c" || arg === "--command") {
      return args[index + 1] ? { command: args[index + 1] } : { unreadable: true };
    }
    if (arg.startsWith("--command=")) return { command: arg.slice("--command=".length) };
    if (program === "runuser" && ["-u", "--user"].includes(arg)) {
      if (!args[index + 1]) return { unreadable: true };
      index += 1;
      continue;
    }
    if (program === "runuser" && arg.startsWith("--user=")) continue;
    if (program === "runuser" && arg === "--") {
      return args[index + 1] ? { command: commandText(args.slice(index + 1)) } : {};
    }
  }
  return {};
}

export function shellInvocation(words: readonly string[], commandRedirects: readonly RedirectTarget[]): ShellInvocation {
  const program = basename(words[0] ?? "");
  if (program === "source" || program === ".") return words[1] ? { script: words[1] } : {};
  if (program === "su" || program === "runuser") return privilegeCommand(program, words.slice(1));
  if (!SAFE_OPS_SHELLS.has(program)) return {};
  const input = commandRedirects.find((redirect) => redirect.operator === "<");
  if (input) return { script: input.target };
  const args = words.slice(1);
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--") return args[index + 1] ? { script: args[index + 1] } : {};
    if (["--rcfile", "--init-file"].includes(arg)) { index += 1; continue; }
    if (arg.startsWith("--")) continue;
    if (/^-[^-]+$/.test(arg)) {
      if (arg.slice(1).includes("c")) {
        const commandAt = index + 1 + (args[index + 1] === "--" ? 1 : 0);
        return args[commandAt] ? { command: args[commandAt] } : { unreadable: true };
      }
      if (["-o", "-O"].includes(arg)) index += 1;
      continue;
    }
    return { script: arg };
  }
  return {};
}
