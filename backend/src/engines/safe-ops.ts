// Safe operations command matching for the control-plane approval policy.
// The repository has a shell quoting helper but no shell parser in its declared
// dependencies. Shell is not a data format with a standard JavaScript parser,
// so this scanner deliberately recognizes only the bounded syntax needed here.
import { scanSafeOpsCommand, type ParsedCommand } from "./safe-ops-scanner";
import { SAFE_OPS_AWK_PROGRAMS, SAFE_OPS_INTERPRETER_PROGRAMS, SAFE_OPS_REMOTE_COMMAND_PROGRAMS, SAFE_OPS_TASK_RUNNER_PROGRAMS, safeOpsProgramMatches, safeOpsRunnerInvocationMatches, safeOpsRunnerProgramMatches } from "./safe-ops-runners";
import { SAFE_OPS_SHELLS, shellInvocation } from "./safe-ops-wrappers";
export const SAFE_OPS_CATEGORIES = ["delete-or-overwrite", "services", "network", "credentials"] as const;
export type SafeOpsCategory = (typeof SAFE_OPS_CATEGORIES)[number];
export interface SafeOpsRule {
  readonly id: string;
  readonly category: SafeOpsCategory;
  readonly description: string;
  /** Basenames of executables this rule recognizes. */
  readonly programs: readonly string[];
  /** Optional argument token sequences. Any one sequence is sufficient. */
  readonly argumentSequences?: readonly (readonly string[])[];
  /** Shell syntax used when the rule is not associated with an executable. */
  readonly matchedBy?: "redirect" | "script" | "unreadable";
}
export interface SafeOpsMatch { readonly rule: SafeOpsRule; readonly command: string; }
const rule = (
  id: string,
  category: SafeOpsCategory,
  description: string,
  programs: readonly string[],
  argumentSequences?: readonly (readonly string[])[],
  matchedBy?: SafeOpsRule["matchedBy"],
): SafeOpsRule => ({
  id,
  category,
  description,
  programs,
  ...(argumentSequences ? { argumentSequences } : {}),
  ...(matchedBy ? { matchedBy } : {}),
});
export const SAFE_OPS_RULES: readonly SafeOpsRule[] = [
  rule("delete.rm", "delete-or-overwrite", "Removes files or directories with rm.", ["rm"]),
  rule("delete.file-tools", "delete-or-overwrite", "Deletes or destroys file contents with rmdir, shred, or truncate.", ["rmdir", "shred", "truncate"]),
  rule("overwrite.dd", "delete-or-overwrite", "Writes a dd output file through an of argument.", ["dd"], [["of="]]),
  rule("delete.filesystem", "delete-or-overwrite", "Creates or wipes a filesystem with mkfs or wipefs.", ["mkfs", "wipefs"]),
  rule("overwrite.redirect", "delete-or-overwrite", "Truncates a file with an output redirect other than /dev/null.", [], undefined, "redirect"),
  rule("overwrite.in-place", "delete-or-overwrite", "Overwrites files with tee or in-place sed and perl edits.", ["tee", "sed", "perl"]),
  rule("delete.find", "delete-or-overwrite", "Deletes paths through find -delete or find actions that run rm with -exec, -execdir, -ok, or -okdir.", ["find"], [["-delete"], ["-exec", "rm"]]),
  rule("delete.git", "delete-or-overwrite", "Discards repository files with git clean -f or git reset --hard.", ["git"], [["clean", "-f"], ["reset", "--hard"]]),
  rule("delete.root-permissions", "delete-or-overwrite", "Recursively changes ownership or permissions at the filesystem root.", ["chmod", "chown"], [["-R", "/"]]),
  rule("services.systemctl", "services", "Stops, disables, masks, restarts, kills, reloads, isolates, powers off, reboots, halts, kexecs, suspends, hibernates, or enters emergency or rescue mode through systemctl.", ["systemctl"], [["stop"], ["disable"], ["mask"], ["restart"], ["kill"], ["daemon-reload"], ["isolate"], ["poweroff"], ["reboot"], ["halt"], ["kexec"], ["suspend"], ["hibernate"], ["hybrid-sleep"], ["emergency"], ["rescue"]]),
  rule("services.service", "services", "Stops or restarts a service through the service command.", ["service"], [["stop"], ["restart"]]),
  rule("services.power", "services", "Shuts down, reboots, halts, powers off, or changes to init level 0 or 6.", ["shutdown", "reboot", "halt", "poweroff", "init"]),
  rule("services.process", "services", "Sends a terminating or state-changing signal to processes.", ["kill", "pkill", "killall"]),
  rule("services.crontab", "services", "Removes the current crontab.", ["crontab"], [["-r"]]),
  rule("network.firewall", "network", "Changes firewall rules with iptables, nft, ufw, or firewall-cmd.", ["iptables", "ip6tables", "nft", "ufw", "firewall-cmd"]),
  rule("network.ip", "network", "Changes links, addresses, or routes through ip.", ["ip"], [["link", "set"], ["link", "add"], ["link", "del"], ["link", "flush"], ["addr", "set"], ["addr", "add"], ["addr", "del"], ["addr", "flush"], ["route", "set"], ["route", "add"], ["route", "del"], ["route", "flush"], ["route", "replace"], ["route", "change"], ["route", "append"]]),
  rule("network.ifconfig", "network", "Changes an interface through ifconfig with arguments.", ["ifconfig"]),
  rule("network.nmcli", "network", "Modifies, deletes, or brings down a NetworkManager connection.", ["nmcli"], [["con", "modify"], ["con", "delete"], ["con", "down"], ["connection", "modify"], ["connection", "delete"], ["connection", "down"]]),
  rule("credentials.path", "credentials", "Writes, moves, removes, or edits SSH, account, cloud, sudoers, or environment credential files.", ["cp", "mv", "install", "touch", "tee", "sed", "perl", "ed", "vi", "vim", "nano", "emacs", "sudoedit", "rm", "rmdir", "shred", "truncate"]),
  rule("credentials.password", "credentials", "Changes account passwords with passwd or chpasswd.", ["passwd", "chpasswd"]),
  rule("credentials.user", "credentials", "Adds, removes, or modifies a user account.", ["useradd", "userdel", "usermod"]),
  rule("credentials.ssh-key", "credentials", "Generates an SSH key at an explicit output path that may replace a key.", ["ssh-keygen"], [["-f"]]),
  rule("delete.container", "delete-or-overwrite", "Removes containers, images, volumes, or prunes container data.", ["docker", "podman"], [["rm"], ["rmi"], ["prune"], ["volume", "rm"]]),
  rule("delete.kubernetes", "delete-or-overwrite", "Deletes Kubernetes resources.", ["kubectl"], [["delete"]]),
  rule("delete.terraform", "delete-or-overwrite", "Destroys infrastructure through Terraform destroy or apply -destroy.", ["terraform"], [["destroy"], ["apply", "-destroy"]]),
  rule("delete.database", "delete-or-overwrite", "Runs DROP or TRUNCATE SQL through psql or mysql command text.", ["psql", "mysql"], [["-c", "DROP"], ["-c", "TRUNCATE"]]),
  rule("execute.remote-command", "delete-or-overwrite", "Opens an SSH session or runs a remote command whose effects cannot be inspected.", SAFE_OPS_REMOTE_COMMAND_PROGRAMS),
  rule("execute.task-runner", "delete-or-overwrite", "Runs a package manager or task runner; every invocation remains pending.", SAFE_OPS_TASK_RUNNER_PROGRAMS),
  rule("execute.interpreter", "delete-or-overwrite", "Runs inline code or a script through a general-purpose interpreter whose effects cannot be inspected.", SAFE_OPS_INTERPRETER_PROGRAMS),
  rule("execute.awk", "delete-or-overwrite", "Runs an awk program whose effects the control plane cannot inspect.", SAFE_OPS_AWK_PROGRAMS),
  rule("delete.script", "delete-or-overwrite", "Runs a script whose contents the control plane cannot inspect.", ["sh", "bash", "zsh", "dash", "ksh", "mksh", "fish"], undefined, "script"),
  rule("delete.shell-stream", "delete-or-overwrite", "Runs shell commands supplied through a pipe or heredoc.", ["sh", "bash", "zsh", "dash", "ksh", "mksh", "fish"]),
  rule("delete.unreadable", "delete-or-overwrite", "Cannot safely read a command because it is too large, malformed, or nested too deeply.", [], undefined, "unreadable"),
] as const;
const MAX_COMMAND_LENGTH = 64 * 1024;
const MAX_DEPTH = 6;
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;
const EXTRA_PROGRAM = /^[A-Za-z0-9_.+-]+$/;
const RULE_ID = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/;
function validateRules(extraRules: readonly SafeOpsRule[]): void {
  if (extraRules.length > 100) throw new Error("safe-ops rules cannot contain more than 100 workspace rules");
  for (const candidate of extraRules) {
    if (!candidate || typeof candidate !== "object") throw new Error("safe-ops rule must be an object");
    if (typeof candidate.id !== "string" || !RULE_ID.test(candidate.id)) throw new Error(`safe-ops rule id is invalid: ${candidate.id}`);
    if (!(SAFE_OPS_CATEGORIES as readonly string[]).includes(candidate.category)) {
      throw new Error(`safe-ops rule ${candidate.id} has an invalid category`);
    }
    if (typeof candidate.description !== "string" || !candidate.description || candidate.description.includes("\n")) {
      throw new Error(`safe-ops rule ${candidate.id} needs a one-line description`);
    }
    if (!Array.isArray(candidate.programs) || candidate.programs.length > 32 || candidate.programs.some((program) => typeof program !== "string" || !EXTRA_PROGRAM.test(program) || program.length > 128)) {
      throw new Error(`safe-ops rule ${candidate.id} has an invalid program name`);
    }
    if (!candidate.programs.length) throw new Error(`safe-ops rule ${candidate.id} needs a program`);
    if (candidate.matchedBy !== undefined) throw new Error(`safe-ops rule ${candidate.id} cannot use a syntax matcher`);
    if (candidate.argumentSequences !== undefined && !Array.isArray(candidate.argumentSequences)) {
      throw new Error(`safe-ops rule ${candidate.id} has invalid argument sequences`);
    }
    if ((candidate.argumentSequences?.length ?? 0) > 32) {
      throw new Error(`safe-ops rule ${candidate.id} has too many argument sequences`);
    }
    for (const sequence of candidate.argumentSequences ?? []) {
      if (!Array.isArray(sequence) || !sequence.length || sequence.length > 16 || sequence.some((token) => typeof token !== "string" || !token || token.length > 256 || /[\r\n]/.test(token))) {
        throw new Error(`safe-ops rule ${candidate.id} has an invalid argument sequence`);
      }
    }
  }
}
function basename(program: string): string { return program.slice(program.lastIndexOf("/") + 1); }
interface Unwrapped {
  readonly words: readonly string[]; readonly unsafeWords: readonly boolean[]; readonly nested: readonly string[];
  readonly wrappers?: readonly string[]; readonly bindings?: boolean;
  readonly unreadable?: boolean; readonly unsupported?: boolean;
  /** The command runs as a `coproc`: in the background, binding COPROC, COPROC_PID and two pipes. */
  readonly coprocess?: boolean;
}

interface UnwrapStep {
  readonly index: number; readonly nested: readonly string[]; readonly unreadable?: boolean;
  readonly wrappers?: readonly string[]; readonly bindings?: boolean;
  readonly empty?: boolean; readonly sudoEdit?: boolean; readonly unsupported?: boolean;
}

interface WrapperOptionDefinition {
  readonly shortValues: string;
  readonly longValues: readonly string[];
  readonly shortAttachedValues?: string;
  readonly longAttachedValues?: readonly string[];
  readonly shortFlags?: string;
  readonly longFlags?: readonly string[];
  readonly unknownOptions?: "skip" | "stop";
}

// Value-taking options from the GNU/BSD manuals. Keeping these in one table is
// important: a missed operand can otherwise be mistaken for the wrapped command.
const WRAPPER_OPTIONS: Readonly<Record<string, WrapperOptionDefinition>> = {
  exec: { shortValues: "a", longValues: [], shortFlags: "cl", unknownOptions: "skip" },
  nice: { shortValues: "n", longValues: ["adjustment"], unknownOptions: "stop" },
  env: {
    shortValues: "aCPuS",
    longValues: ["argv0", "chdir", "split-string", "unset"],
    longAttachedValues: ["block-signal", "default-signal", "ignore-signal"],
    shortFlags: "i0v",
    longFlags: ["debug", "ignore-environment", "list-signal-handling", "null"],
    unknownOptions: "skip",
  },
  sudo: {
    shortValues: "CDRTUacghprtu",
    longValues: [
      "auth-type", "chdir", "chroot", "close-from", "command-timeout", "group", "host",
      "login-class", "other-user", "prompt", "role", "type", "user",
    ],
    longAttachedValues: ["preserve-env"],
    unknownOptions: "skip",
  },
  doas: { shortValues: "aCu", longValues: [], shortFlags: "Lns", unknownOptions: "stop" },
  timeout: {
    shortValues: "ks",
    longValues: ["kill-after", "signal"],
    shortFlags: "fv",
    longFlags: ["foreground", "preserve-status", "verbose"],
    unknownOptions: "skip",
  },
  nohup: { shortValues: "", longValues: [], unknownOptions: "skip" },
  ionice: {
    shortValues: "cnpPu",
    longValues: ["class", "classdata", "pgid", "pid", "uid"],
    shortFlags: "t",
    longFlags: ["ignore"],
    unknownOptions: "stop",
  },
  stdbuf: { shortValues: "ioe", longValues: ["input", "output", "error"], unknownOptions: "stop" },
  command: { shortValues: "", longValues: [], shortFlags: "pVv", unknownOptions: "skip" },
  builtin: { shortValues: "", longValues: [], unknownOptions: "stop" },
  time: {
    shortValues: "fo",
    longValues: ["format", "output"],
    shortFlags: "ahlpqvV",
    longFlags: ["append", "portability", "quiet", "verbose"],
    unknownOptions: "stop",
  },
  xargs: {
    shortValues: "aEdIJLnPRSs",
    longValues: [
      "arg-file", "delimiter", "eof", "max-args", "max-chars", "max-lines", "max-procs",
      "process-slot-var",
    ],
    shortAttachedValues: "eil",
    longAttachedValues: ["replace"],
    shortFlags: "0oprtx",
    longFlags: ["exit", "interactive", "no-run-if-empty", "null", "replace", "verbose"],
    unknownOptions: "skip",
  },
  chroot: {
    shortValues: "Ggu",
    longValues: ["groups", "userspec"],
    longFlags: ["skip-chdir"],
    unknownOptions: "stop",
  },
  setsid: {
    shortValues: "",
    longValues: [],
    shortFlags: "cfw",
    longFlags: ["ctty", "fork", "wait"],
    unknownOptions: "stop",
  },
  busybox: { shortValues: "", longValues: [], unknownOptions: "skip" },
};

interface ParsedWrapperOptions {
  readonly index: number;
  readonly values: ReadonlyMap<string, string>;
  readonly present: ReadonlySet<string>;
  readonly unreadable?: boolean;
  readonly stopped?: boolean;
}

function parseWrapperOptions(
  words: readonly string[],
  start: number,
  definition: WrapperOptionDefinition,
): ParsedWrapperOptions {
  let index = start;
  const values = new Map<string, string>();
  const present = new Set<string>();
  const shortValues = new Set(definition.shortValues);
  const shortAttachedValues = new Set(definition.shortAttachedValues ?? "");
  const shortFlags = new Set(definition.shortFlags ?? "");
  const longValues = new Set(definition.longValues);
  const longAttachedValues = new Set(definition.longAttachedValues ?? []);
  const longFlags = new Set(definition.longFlags ?? []);

  while ((words[index] ?? "").startsWith("-") && words[index] !== "-") {
    const option = words[index++]!;
    if (option === "--") break;
    if (option.startsWith("--")) {
      const equalsAt = option.indexOf("=");
      const name = option.slice(2, equalsAt < 0 ? undefined : equalsAt);
      if (longValues.has(name)) {
        const value = equalsAt < 0 ? words[index++] : option.slice(equalsAt + 1);
        if (!value) return { index, values, present, unreadable: true };
        present.add(name);
        values.set(name, value);
      } else if (longAttachedValues.has(name)) {
        present.add(name);
        if (equalsAt >= 0) values.set(name, option.slice(equalsAt + 1));
      } else if (longFlags.has(name) || definition.unknownOptions === "skip") {
        present.add(name);
      } else {
        return { index: index - 1, values, present, stopped: true };
      }
      continue;
    }

    let recognized = true;
    for (let offset = 1; offset < option.length; offset += 1) {
      const name = option[offset]!;
      if (shortValues.has(name)) {
        const attached = option.slice(offset + 1);
        const value = attached || words[index++];
        if (!value) return { index, values, present, unreadable: true };
        present.add(name);
        values.set(name, value);
        break;
      }
      if (shortAttachedValues.has(name)) {
        present.add(name);
        const attached = option.slice(offset + 1);
        if (attached) values.set(name, attached);
        break;
      }
      if (shortFlags.has(name) || definition.unknownOptions === "skip") {
        present.add(name);
        continue;
      }
      recognized = false;
      break;
    }
    if (!recognized) return { index: index - 1, values, present, stopped: true };
  }
  return { index, values, present };
}

function unwrap(words: readonly string[], start: number): UnwrapStep {
  let index = start;
  const nested: string[] = [];
  const wrappers: string[] = [];
  let bindings = false;
  while (IDENTIFIER.test(words[index] ?? "")) { bindings = true; index += 1; }
  for (;;) {
    const program = basename(words[index] ?? "");
    if (program === "sudo" || program === "doas" || program === "env" || program === "nice" ||
      program === "timeout" || Object.hasOwn(WRAPPER_OPTIONS, program)) wrappers.push(program);
    if (program === "sudo") {
      index += 1;
      const parsed = parseWrapperOptions(words, index, WRAPPER_OPTIONS.sudo!);
      if (parsed.unreadable) return { index: words.length, nested, empty: true };
      index = parsed.index;
      if (parsed.present.has("e") || parsed.present.has("edit")) return { index, nested, sudoEdit: true };
    } else if (program === "doas") {
      index += 1;
      const parsed = parseWrapperOptions(words, index, WRAPPER_OPTIONS.doas!);
      if (parsed.unreadable) return { index: parsed.index, nested, unreadable: true };
      if (parsed.stopped) return { index: words.length, nested, empty: true };
      index = parsed.index;
      if (parsed.present.has("C") || parsed.present.has("L")) return { index: words.length, nested, empty: true };
    } else if (program === "env") {
      index += 1;
      let split: string | undefined;
      for (;;) {
        const before = index;
        const parsed = parseWrapperOptions(words, index, WRAPPER_OPTIONS.env!);
        if (parsed.unreadable) return { index: parsed.index, nested, unreadable: true };
        index = parsed.index;
        split ??= parsed.values.get("S") ?? parsed.values.get("split-string");
        while (IDENTIFIER.test(words[index] ?? "")) { bindings = true; index += 1; }
        if (index === before) break;
      }
      if (split !== undefined) {
        nested.push([split, ...words.slice(index)].join(" "));
        return { index: words.length, nested, empty: true, unsupported: true };
      }
    } else if (program === "nice") {
      index += 1;
      if (/^--?\d+$/.test(words[index] ?? "")) index += 1;
      else {
        const parsed = parseWrapperOptions(words, index, WRAPPER_OPTIONS.nice!);
        if (parsed.unreadable) return { index: parsed.index, nested, unreadable: true };
        index = parsed.index;
      }
    } else if (program === "timeout") {
      index += 1;
      const parsed = parseWrapperOptions(words, index, WRAPPER_OPTIONS.timeout!);
      if (parsed.unreadable) return { index: parsed.index, nested, unreadable: true };
      index = parsed.index;
      index += 1;
    } else if (WRAPPER_OPTIONS[program]) {
      index += 1;
      const parsed = parseWrapperOptions(words, index, WRAPPER_OPTIONS[program]!);
      if (parsed.unreadable) return { index: parsed.index, nested, unreadable: true };
      if (parsed.stopped) break;
      index = parsed.index;
      if (program === "command" && (parsed.present.has("v") || parsed.present.has("V"))) {
        return { index: words.length, nested, empty: true };
      }
      if (program === "ionice" && ["p", "P", "u", "pid", "pgid", "uid"].some((name) => parsed.present.has(name))) {
        return { index: words.length, nested, empty: true };
      }
      if (program === "chroot") index += 1;
    } else break;
    while (IDENTIFIER.test(words[index] ?? "")) { bindings = true; index += 1; }
  }
  return { index, nested, wrappers, bindings };
}

const RESERVED_WORDS = new Set(["{", "}", "!", "if", "then", "elif", "else", "fi", "do", "done", "while", "until", "coproc", "esac"]);

function skipShellKeywords(words: readonly string[], start: number): number {
  if (words[start] === "for" || words[start] === "case") return words.length;
  let index = start;
  if (words[index] === "function") {
    const bodyAt = words.indexOf("{", index);
    if (bodyAt < 0) return words.length;
    index = bodyAt;
  }
  if (words[index] === "coproc") {
    index += 1;
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(words[index] ?? "") && words[index + 1] === "{") index += 1;
  }
  while (RESERVED_WORDS.has(words[index] ?? "")) {
    index += 1;
  }
  return index;
}

function hasSequence(args: readonly string[], sequence: readonly string[]): boolean {
  if (sequence.length === 1 && sequence[0]!.endsWith("=")) return args.some((arg) => arg.startsWith(sequence[0]!));
  for (let start = 0; start <= args.length - sequence.length; start += 1) {
    if (sequence.every((token, offset) => args[start + offset]?.toLowerCase() === token.toLowerCase())) return true;
  }
  return false;
}

function normalizeLexicalPath(value: string): { readonly path: string; readonly climbedAboveStart: boolean } {
  const absolute = value.startsWith("/");
  const home = value === "~" || value.startsWith("~/");
  const components = value.split("/");
  const normalized: string[] = home ? ["~"] : [];
  const anchorDepth = normalized.length;
  let climbedAboveStart = false;
  for (let index = home ? 1 : 0; index < components.length; index += 1) {
    const component = components[index]!;
    if (!component || component === ".") continue;
    if (component === "..") {
      if (normalized.length > anchorDepth) normalized.pop();
      else if (!absolute && !home) climbedAboveStart = true;
      continue;
    }
    normalized.push(component);
  }
  const path = normalized.join("/");
  return { path: absolute ? `/${path}` : path, climbedAboveStart };
}

function credentialPath(value: string): boolean {
  return lexicalPathCandidates(value).some((path) =>
    /(^|\/)(\.env(?:\.[^/]*)?|\.ssh(?:\/|$)|\.aws\/credentials$|\.config\/gcloud(?:\/|$))/.test(path) ||
    path === "/etc/passwd" || path === "/etc/shadow" || path.startsWith("/etc/sudoers"));
}

function credentialOperand(value: string, unsafe: boolean): boolean {
  if (credentialPath(value)) return true;
  if (!unsafe) return false;
  const expansionAt = value.search(/[?*[$\{]/);
  const prefix = value.slice(0, expansionAt < 0 ? undefined : expansionAt);
  const normalized = normalizeLexicalPath(prefix);
  if (!prefix) return false;
  if (normalized.climbedAboveStart) return true;
  const path = normalized.path;
  if (["/etc/passwd", "/etc/shadow", "/etc/sudoers"].some((target) =>
    target.startsWith(path) || path.startsWith(`${target}/`))) return true;
  const components = path.split("/").filter(Boolean);
  const sensitive = [[".ssh"], [".aws"], [".config", "gcloud"], [".env"]];
  return components.some((_, start) => sensitive.some((target) => {
    const rest = components.slice(start);
    if (rest.length > target.length) return rest.slice(0, target.length).every((part, index) => part === target[index]);
    return rest.every((part, index) => index === rest.length - 1 ? target[index]!.startsWith(part) : part === target[index]);
  }));
}

function lexicalPathCandidates(value: string): readonly string[] {
  const path = value.replace(/^['"]|['"]$/g, "");
  const normalized = normalizeLexicalPath(path);
  return normalized.climbedAboveStart ? [normalized.path, `/${normalized.path}`] : [normalized.path];
}

interface Redirect {
  readonly operator: string;
  readonly target: string;
  readonly unsafeTarget: boolean;
}

const REDIRECT_OPERATORS = new Set(["<", "<<", "<>", ">", ">>", ">|", "&>", "&>>", ">&"]);
const SAFE_REDIRECT_TARGETS = new Set(["/dev/null"]);
const SAFE_TEE_TARGETS = new Set(["/dev/null", "/dev/stdout", "/dev/stderr"]);
function wordsWithoutRedirects(
  words: readonly string[],
  unsafeWords: readonly boolean[],
  operatorWords: readonly boolean[],
): Pick<Unwrapped, "words" | "unsafeWords"> {
  const keptWords: string[] = [];
  const keptUnsafe: boolean[] = [];
  for (let index = 0; index < words.length; index += 1) {
    if (operatorWords[index] && REDIRECT_OPERATORS.has(words[index]!)) { index += 1; continue; }
    keptWords.push(words[index]!);
    keptUnsafe.push(unsafeWords[index] ?? false);
  }
  return { words: keptWords, unsafeWords: keptUnsafe };
}

function normalizeWords(words: readonly string[], unsafeWords: readonly boolean[]): Unwrapped {
  let index = 0;
  const nested: string[] = [];
  const wrappers: string[] = [];
  let bindings = false;
  let coprocess = false;
  for (;;) {
    const before = index;
    index = skipShellKeywords(words, index);
    coprocess ||= words.slice(before, index).includes("coproc");
    const unwrapped = unwrap(words, index);
    nested.push(...unwrapped.nested);
    wrappers.push(...(unwrapped.wrappers ?? []));
    bindings ||= unwrapped.bindings === true;
    if (unwrapped.unreadable) return { words: [], unsafeWords: [], nested, unreadable: true };
    if (unwrapped.unsupported) return { words: [], unsafeWords: [], nested, unsupported: true };
    if (unwrapped.sudoEdit) {
      return {
        words: ["sudoedit", ...words.slice(unwrapped.index)],
        unsafeWords: [false, ...unsafeWords.slice(unwrapped.index)],
        nested,
      };
    }
    index = unwrapped.index;
    if (unwrapped.empty || index === before) break;
  }
  return { words: words.slice(index), unsafeWords: unsafeWords.slice(index), nested, wrappers, bindings, coprocess };
}

function redirects(words: readonly string[], operatorWords: readonly boolean[], unsafeWords: readonly boolean[] = []): readonly Redirect[] {
  const targets: Redirect[] = [];
  for (let index = 0; index < words.length - 1; index += 1) {
    const operator = words[index]!;
    if (operatorWords[index] && REDIRECT_OPERATORS.has(operator)) targets.push({ operator, target: words[index + 1]!, unsafeTarget: unsafeWords[index + 1] ?? false });
  }
  return targets;
}

function overwritesFile(redirect: Redirect): boolean {
  return ["<>", ">", ">>", ">|", "&>", "&>>", ">&"].includes(redirect.operator) &&
    !SAFE_REDIRECT_TARGETS.has(redirect.target) &&
    redirect.target !== "-" &&
    !/^\d+$/.test(redirect.target) &&
    !/^&\d+$/.test(redirect.target);
}

function iptablesIsReadOnly(args: readonly string[]): boolean {
  const readActions = new Set(["L", "S", "C"]);
  const mutatingActions = new Set(["A", "D", "I", "R", "F", "Z", "N", "X", "P", "E"]);
  const longReadActions = new Set(["--list", "--list-rules", "--check"]);
  const longMutatingActions = new Set([
    "--append", "--delete", "--insert", "--replace", "--flush", "--zero", "--new-chain",
    "--delete-chain", "--policy", "--rename-chain",
  ]);
  const valueOptions = new Set(["-t", "--table", "-w", "--wait", "-W", "--wait-interval"]);
  let sawReadAction = false;
  for (let index = 0; index < args.length; index += 1) {
    const option = args[index]!;
    const longName = option.split("=", 1)[0]!;
    if (longMutatingActions.has(longName)) return false;
    if (longReadActions.has(longName)) { sawReadAction = true; continue; }
    if (valueOptions.has(option)) { index += 1; continue; }
    if (option.startsWith("--table=") || option.startsWith("--wait=") || option.startsWith("--wait-interval=")) continue;
    if (!/^-[^-]/.test(option)) continue;
    for (let offset = 1; offset < option.length; offset += 1) {
      const letter = option[offset]!;
      if (mutatingActions.has(letter)) return false;
      if (readActions.has(letter)) sawReadAction = true;
      if (["t", "w", "W"].includes(letter)) break;
    }
  }
  return sawReadAction;
}

function nftIsReadOnly(args: readonly string[]): boolean {
  const flags = new Set(["a", "n", "s", "j", "e", "c", "t", "y"]);
  for (const arg of args) {
    if (arg === "--") continue;
    if (/^-[^-]+$/.test(arg) && [...arg.slice(1)].every((flag) => flags.has(flag))) continue;
    return arg === "list";
  }
  return false;
}

function firewallCmdIsReadOnly(args: readonly string[]): boolean {
  let sawRead = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--zone") { index += 1; continue; }
    if (arg.startsWith("--zone=")) continue;
    if (arg === "--state" || /^(?:--list-|--get-|--query-|--info-)/.test(arg)) {
      sawRead = true;
      if (!arg.includes("=") && /^(?:--query-|--info-)/.test(arg) && !(args[index + 1] ?? "").startsWith("-")) index += 1;
      continue;
    }
    return false;
  }
  return sawRead;
}

function builtInMatches(
  candidate: SafeOpsRule,
  program: string,
  args: readonly string[],
  words: readonly string[],
  operatorWords: readonly boolean[],
): boolean {
  if (safeOpsRunnerProgramMatches(candidate.id, program)) return safeOpsRunnerInvocationMatches(candidate.id, program, args);
  switch (candidate.id) {
    case "overwrite.redirect": {
      return redirects(words, operatorWords).some(overwritesFile);
    }
    case "overwrite.in-place": {
      if (program === "tee") {
        const append = args.some((arg) => arg === "--append" || /^-[^-]*a/.test(arg));
        if (append) return false;
        let optionsEnded = false;
        return args.some((arg) => {
          if (!optionsEnded && arg === "--") { optionsEnded = true; return false; }
          if (!optionsEnded && arg.startsWith("-")) return false;
          return !SAFE_TEE_TARGETS.has(arg);
        });
      }
      if (program === "sed") {
        return args.some((arg) => /^-[^-]*i/.test(arg) || arg === "--in-place" || arg.startsWith("--in-place="));
      }
      return args.some((arg) => /^-[^-]*i/.test(arg) || arg === "--in-place" || arg.startsWith("--in-place="));
    }
    case "services.power":
      return program !== "init" || args[0] === "0" || args[0] === "6";
    case "services.process":
      return program !== "kill" || (args.length > 0 && args[0] !== "-0");
    case "services.systemctl": {
      let index = 0;
      const valueOptions = new Set([
        "-H", "--host", "-M", "--machine", "-t", "--type", "-s", "--signal", "-p", "--property",
        "-n", "--lines", "-o", "--output", "--state", "--kill-whom", "--job-mode", "--root", "--image",
        "--what", "--boot-loader-entry", "--boot-loader-menu", "--timestamp", "--check-inhibitors", "--when",
        "--drop-in", "--preset-mode", "--message", "--reboot-argument", "--image-policy", "--legend",
      ]);
      while ((args[index] ?? "").startsWith("-")) {
        const option = args[index++]!;
        if (valueOptions.has(option)) index += 1;
      }
      return candidate.argumentSequences!.some((sequence) => args[index] === sequence[0]);
    }
    case "network.ifconfig":
      return args.length > 1;
    case "network.firewall":
      if ((program === "iptables" || program === "ip6tables") && iptablesIsReadOnly(args)) return false;
      if (program === "nft" && nftIsReadOnly(args)) return false;
      if (program === "ufw" && args[0] === "status") return false;
      if (program === "firewall-cmd" && firewallCmdIsReadOnly(args)) return false;
      return true;
    case "network.ip": {
      let index = 0;
      const valueOptions = new Set(["-n", "-netns", "-b", "-batch", "-rc", "-rcvbuf", "-l", "-loops", "-f", "-family"]);
      while ((args[index] ?? "").startsWith("-")) {
        const option = args[index++]!;
        if (option === "-b" || option === "-batch" || option.startsWith("-b=") || option.startsWith("-batch=")) return true;
        if (valueOptions.has(option)) index += 1;
      }
      const object = args[index];
      const action = args[index + 1];
      const objects = new Set(["link", "l", "addr", "address", "a", "route", "r"]);
      return objects.has(object ?? "") && ["set", "add", "del", "delete", "flush", "replace", "change", "append"].includes(action ?? "");
    }
    case "delete.filesystem":
      return program === "wipefs" || program.startsWith("mkfs");
    case "delete.database": {
      const options = program === "mysql" ? ["-e", "--execute"] : ["-c", "--command"];
      for (let index = 0; index < args.length; index += 1) {
        const option = options.find((candidate) => args[index] === candidate ||
          args[index]!.startsWith(`${candidate}=`) ||
          (candidate.length === 2 && args[index]!.startsWith(candidate) && args[index]!.length > 2));
        if (!option) continue;
        const sql = args[index] === option ? args[index + 1] :
          args[index]!.slice(option.length + (args[index]![option.length] === "=" ? 1 : 0));
        if (/\b(?:DROP|TRUNCATE)\b/i.test(sql ?? "")) return true;
      }
      return false;
    }
    case "credentials.ssh-key": {
      let outputPath = false;
      let readOnly = false;
      for (const arg of args) {
        if (!/^-[^-]/.test(arg)) continue;
        const options = arg.slice(1);
        const outputAt = options.indexOf("f");
        const optionPrefix = outputAt < 0 ? options : options.slice(0, outputAt);
        if (optionPrefix.includes("l") || optionPrefix.includes("y")) readOnly = true;
        if (outputAt >= 0) outputPath = true;
      }
      return outputPath && !readOnly;
    }
    case "delete.root-permissions":
      return args.some((arg) => lexicalPathCandidates(arg).some((path) => path === "/" || /^\/[^/]*[?*\[]/.test(path))) &&
        args.some((arg) => arg === "-R" || arg === "--recursive" || /^-[^-]*R/.test(arg));
    case "delete.container": {
      let index = 0;
      const valueOptions = new Set(program === "docker"
        ? ["--config", "-c", "--context", "-H", "--host", "-l", "--log-level", "--tlscacert", "--tlscert", "--tlskey"]
        : ["--connection", "--url", "--identity", "--log-level", "--events-backend", "--runtime", "--storage-driver", "--root", "--runroot", "--tmpdir"]);
      while ((args[index] ?? "").startsWith("-")) {
        const option = args[index++]!;
        if (valueOptions.has(option)) index += 1;
      }
      const command = args[index];
      const action = args[index + 1];
      return ["rm", "rmi", "prune"].includes(command ?? "") ||
        (command === "volume" && action === "rm") || action === "prune";
    }
    case "delete.terraform": {
      let index = 0;
      while ((args[index] ?? "").startsWith("-")) index += 1;
      return args[index] === "destroy" || (args[index] === "apply" && args.slice(index + 1).includes("-destroy"));
    }
    case "delete.git":
      for (let index = 0; index < args.length;) {
        const option = args[index]!;
        if (["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--attr-source", "--config-env"].includes(option)) { index += 2; continue; }
        if (option.startsWith("-")) { index += 1; continue; }
        return (option === "clean" && args.slice(index + 1).some((arg) => /^-[^-]*f/.test(arg) || arg === "--force")) ||
          (option === "reset" && args.slice(index + 1).includes("--hard"));
      }
      return false;
    case "delete.find": {
      if (args.includes("-delete")) return true;
      for (let index = 0; index < args.length; index += 1) {
        if (["-exec", "-execdir", "-ok", "-okdir"].includes(args[index]!) && basename(args[index + 1] ?? "") === "rm") return true;
      }
      return false;
    }
    default:
      return candidate.argumentSequences?.some((sequence) => hasSequence(args, sequence)) ?? true;
  }
}

function opaqueProgram(words: readonly string[], rules: readonly SafeOpsRule[]): string | null {
  const raw = words[0] ?? "";
  if (!raw.includes("/")) return null;
  const program = basename(raw);
  const known = rules.some((candidate) => safeOpsProgramMatches(candidate.id, candidate.programs, program)) ||
    SAFE_OPS_SHELLS.has(program) || Object.hasOwn(WRAPPER_OPTIONS, program);
  return known ? null : raw;
}

function matchAtDepth(
  command: string,
  rules: readonly SafeOpsRule[],
  scriptTexts: Readonly<Record<string, string>>,
  depth: number,
): SafeOpsMatch | null {
  const unreadable = rules.find((candidate) => candidate.id === "delete.unreadable")!;
  const credentials = rules.find((candidate) => candidate.id === "credentials.path")!;
  if (command.length > MAX_COMMAND_LENGTH || depth > MAX_DEPTH) return { rule: unreadable, command: command.slice(0, MAX_COMMAND_LENGTH) };
  const parsed = scanSafeOpsCommand(command);
  if (parsed.malformed) return { rule: unreadable, command };
  for (const nested of parsed.nested) {
    const match = matchAtDepth(nested, rules, scriptTexts, depth + 1);
    if (match) return match;
  }
  for (const segment of parsed.commands) {
    const commandRedirects = redirects(segment.words, segment.operatorWords, segment.unsafeWords);
    if (commandRedirects.some((redirect) => credentialOperand(redirect.target, redirect.unsafeTarget))) {
      return { rule: credentials, command: segment.text };
    }
    if (commandRedirects.some(overwritesFile)) {
      return { rule: rules.find((candidate) => candidate.id === "overwrite.redirect")!, command: segment.text };
    }
    const executableWords = wordsWithoutRedirects(segment.words, segment.unsafeWords, segment.operatorWords);
    const unwrapped = normalizeWords(executableWords.words, executableWords.unsafeWords);
    if (unwrapped.unreadable) return { rule: unreadable, command: segment.text };
    for (const inner of unwrapped.nested) {
      const match = matchAtDepth(inner, rules, scriptTexts, depth + 1);
      if (match) return match;
    }
    const words = unwrapped.words;
    if (!words.length) continue;
    if (unwrapped.unsafeWords[0]) return { rule: unreadable, command: segment.text };
    const program = basename(words[0]!);
    const args = words.slice(1);
    const unsafeArgs = unwrapped.unsafeWords.slice(1);
    if (program === "eval") {
      if (!args.length) continue;
      const match = matchAtDepth(args.join(" "), rules, scriptTexts, depth + 1);
      if (match) return match;
    }
    const shell = shellInvocation(words, commandRedirects);
    if (shell.unreadable) return { rule: unreadable, command: segment.text };
    if (shell.command !== undefined) {
      if (!shell.command) return { rule: unreadable, command: segment.text };
      const match = matchAtDepth(shell.command, rules, scriptTexts, depth + 1);
      if (match) return match;
    }
    const script = shell.script ?? opaqueProgram(words, rules);
    if (script) {
      if (Object.hasOwn(scriptTexts, script) && typeof scriptTexts[script] === "string") {
        const match = matchAtDepth(scriptTexts[script], rules, scriptTexts, depth + 1);
        if (match) return match;
      } else {
        return { rule: rules.find((candidate) => candidate.id === "delete.script")!, command: segment.text };
      }
    }
    if (SAFE_OPS_SHELLS.has(program) && (["|", "|&"].includes(segment.separatorBefore ?? "") ||
      segment.words.some((word, index) => segment.operatorWords[index] && word === "<<"))) {
      return { rule: rules.find((candidate) => candidate.id === "delete.shell-stream")!, command: segment.text };
    }
    if (credentials.programs.includes(program) && args.some((arg, index) => credentialOperand(arg, unsafeArgs[index] ?? false))) {
      return { rule: credentials, command: segment.text };
    }
    for (const candidate of rules) {
      if (["delete.script", "delete.shell-stream", "delete.unreadable"].includes(candidate.id)) continue;
      if (candidate.id === "credentials.path") continue;
      if (candidate.matchedBy === "redirect") continue;
      if (!safeOpsProgramMatches(candidate.id, candidate.programs, program) &&
        !(candidate.id === "delete.filesystem" && program.startsWith("mkfs."))) continue;
      if (builtInMatches(candidate, program, args, segment.words, segment.operatorWords)) return { rule: candidate, command: segment.text };
    }
  }
  return null;
}

export function safeOpsCommandShape(segment: ParsedCommand) {
  const executable = wordsWithoutRedirects(segment.words, segment.unsafeWords, segment.operatorWords);
  const notPlain = segment.plainWords.map((plain) => !plain);
  const plain = wordsWithoutRedirects(segment.words, notPlain, segment.operatorWords);
  const unwrapped = normalizeWords(executable.words, executable.unsafeWords);
  const literal = normalizeWords(executable.words, plain.unsafeWords);
  const shell = shellInvocation(unwrapped.words, redirects(segment.words, segment.operatorWords, segment.unsafeWords));
  return { unwrapped, literal, shell };
}

/** Returns the first unsafe simple command, scanning nested shell forms too. */
export function matchSafeOps(
  command: string,
  extraRules: readonly SafeOpsRule[] = [],
  scriptTexts: Readonly<Record<string, string>> = {},
): SafeOpsMatch | null {
  validateRules(extraRules);
  const ids = new Set<string>();
  const repeated = extraRules.find((candidate) => ids.has(candidate.id) || !ids.add(candidate.id));
  if (repeated) throw new Error(`safe-ops rule id is repeated: ${repeated.id}`);
  const duplicate = extraRules.find((candidate) => SAFE_OPS_RULES.some((builtIn) => builtIn.id === candidate.id));
  if (duplicate) throw new Error(`safe-ops rule id already exists: ${duplicate.id}`);
  return matchAtDepth(command, [...extraRules, ...SAFE_OPS_RULES], scriptTexts, 0);
}
