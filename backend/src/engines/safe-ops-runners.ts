// Fail-closed matching for interpreters and task runners. These programs can
// execute code that the control plane cannot inspect before approving it.

export const SAFE_OPS_INTERPRETER_PROGRAMS = [
  "python", "python3", "pypy", "pypy3", "node", "nodejs", "perl", "ruby", "php", "deno",
] as const;

export const SAFE_OPS_TASK_RUNNER_PROGRAMS = [
  "npm", "pnpm", "yarn", "bun", "cargo", "go", "make", "just", "npx", "bunx",
  "deno", "pip", "poetry", "uv", "gradle", "gradlew", "mvn", "rake", "composer",
] as const;

export const SAFE_OPS_REMOTE_COMMAND_PROGRAMS = ["ssh"] as const;
export const SAFE_OPS_AWK_PROGRAMS = ["awk", "gawk", "mawk", "nawk"] as const;

const VERSIONED_INTERPRETER = /^(?:python|pypy|ruby|php|perl)\d*(?:\.\d+)*$/;
const VERSIONED_PIP = /^pip\d*(?:\.\d+)*$/;

const INTERPRETER_METADATA_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  python: new Set(["-V", "--version", "-h", "--help"]),
  pypy: new Set(["-V", "--version", "-h", "--help"]),
  node: new Set(["-v", "--version", "-h", "--help"]),
  perl: new Set(["-v", "-V", "--version", "-h", "--help"]),
  ruby: new Set(["-v", "--version", "-h", "--help"]),
  php: new Set(["-v", "--version", "-h", "--help"]),
  deno: new Set(["-V", "--version", "-h", "--help"]),
};
const TASK_RUNNER_METADATA_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  npm: new Set(["--version", "-v", "--help", "-h"]),
  pnpm: new Set(["--version", "-v", "--help", "-h"]),
  yarn: new Set(["--version", "-v", "--help", "-h"]),
  bun: new Set(["--version", "-v", "--help", "-h"]),
  cargo: new Set(["--version", "-V", "--help", "-h"]),
  go: new Set(["version", "help"]),
  make: new Set(["--version", "-v", "--help", "-h"]),
  npx: new Set(["--version", "-v", "--help", "-h"]),
  bunx: new Set(["--version", "-v", "--help", "-h"]),
  deno: new Set(["--version", "-V", "--help", "-h"]),
  pip: new Set(["--version", "-V", "--help", "-h"]),
  poetry: new Set(["--version", "-V", "--help", "-h"]),
  uv: new Set(["--version", "-V", "--help", "-h"]),
  gradle: new Set(["--version", "-v", "--help", "-h"]),
  gradlew: new Set(["--version", "-v", "--help", "-h"]),
  mvn: new Set(["--version", "-v", "--help", "-h"]),
  composer: new Set(["--version", "-V", "--help", "-h"]),
};

function taskRunnerFamily(program: string): string {
  if (VERSIONED_PIP.test(program)) return "pip";
  return program;
}

function interpreterFamily(program: string): string {
  if (program === "nodejs") return "node";
  return /^(python|pypy|ruby|php|perl)/.exec(program)?.[1] ?? program;
}

export function safeOpsRunnerProgramMatches(ruleId: string, program: string): boolean {
  if (ruleId === "execute.interpreter") {
    return VERSIONED_INTERPRETER.test(program) ||
      (SAFE_OPS_INTERPRETER_PROGRAMS as readonly string[]).includes(program);
  }
  if (ruleId === "execute.remote-command") {
    return (SAFE_OPS_REMOTE_COMMAND_PROGRAMS as readonly string[]).includes(program);
  }
  if (ruleId === "execute.awk") {
    return (SAFE_OPS_AWK_PROGRAMS as readonly string[]).includes(program);
  }
  if (ruleId !== "execute.task-runner") return false;
  return VERSIONED_PIP.test(program) ||
    (SAFE_OPS_TASK_RUNNER_PROGRAMS as readonly string[]).includes(program);
}

export function safeOpsProgramMatches(
  ruleId: string,
  rulePrograms: readonly string[],
  program: string,
): boolean {
  return rulePrograms.some((name) => name.endsWith("*")
    ? program.startsWith(name.slice(0, -1))
    : name === program) || safeOpsRunnerProgramMatches(ruleId, program);
}

export function safeOpsRunnerInvocationMatches(
  ruleId: string,
  program: string,
  args: readonly string[],
): boolean {
  if (!safeOpsRunnerProgramMatches(ruleId, program)) return false;
  const metadataFlags = ruleId === "execute.interpreter"
    ? INTERPRETER_METADATA_FLAGS[interpreterFamily(program)]
    : TASK_RUNNER_METADATA_FLAGS[taskRunnerFamily(program)];
  if (args.length === 1 && metadataFlags?.has(args[0]!)) return false;
  return true;
}
