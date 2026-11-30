import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const PINNED_TYPESCRIPT = "typescript@5.9.3";
// One target at a time: parallel `bunx -p typescript` runs race on bunx's shared
// install folder ("Failed to link typescript", "no binary named tsc"). Pass --jobs N to
// run more at once on a machine where that cache is already warm.
export const DEFAULT_JOBS = 1;

export interface TypecheckTarget {
  dir: string;
  command: string[];
}

export interface CommandResult {
  exitCode: number;
  output: string;
}

export type CommandRunner = (command: readonly string[], cwd: string) => Promise<CommandResult>;

export interface TypecheckRunResult {
  passed: number;
  failed: number;
  exitCode: 0 | 1;
}

function readTarget(rootDir: string, dir: string): TypecheckTarget {
  const packageJsonPath = join(rootDir, dir, "package.json");
  if (!existsSync(packageJsonPath)) {
    throw new Error(`required package.json is missing: ${dir}/package.json`);
  }
  const packageJson = JSON.parse(readFileSync(packageJsonPath, "utf8"));
  const command = packageJson.scripts?.typecheck
    ? ["bun", "run", "typecheck"]
    : ["bunx", "-p", PINNED_TYPESCRIPT, "tsc", "--noEmit"];
  return { dir, command };
}

export function discoverTypecheckTargets(rootDir: string): TypecheckTarget[] {
  for (const dir of ["frontend", "backend", "packages"]) {
    if (!existsSync(join(rootDir, dir))) throw new Error(`required directory is missing: ${dir}`);
  }

  const packageDirs = readdirSync(join(rootDir, "packages"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(rootDir, "packages", entry.name, "package.json")))
    .map((entry) => `packages/${entry.name}`)
    .sort();
  if (packageDirs.length === 0) throw new Error("no packages with package.json found under packages/");

  return ["frontend", "backend", ...packageDirs].map((dir) => readTarget(rootDir, dir));
}

export const runCommand: CommandRunner = async (command, cwd) => {
  const child = Bun.spawn([...command], { cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { exitCode, output: stderr + stdout };
};

export async function runTypechecks(
  rootDir: string,
  options: {
    jobs?: number;
    commandRunner?: CommandRunner;
    write?: (line: string) => void;
  } = {},
): Promise<TypecheckRunResult> {
  const targets = discoverTypecheckTargets(rootDir);
  const jobs = options.jobs ?? DEFAULT_JOBS;
  if (!Number.isInteger(jobs) || jobs < 1) throw new Error(`jobs must be a positive integer, received: ${jobs}`);
  const commandRunner = options.commandRunner ?? runCommand;
  const write = options.write ?? console.log;
  const warmupCommand = ["bunx", "-p", PINNED_TYPESCRIPT, "tsc", "--version"];
  let warmup: CommandResult;
  try {
    warmup = await commandRunner(warmupCommand, rootDir);
  } catch (error) {
    warmup = { exitCode: 1, output: error instanceof Error ? error.stack ?? error.message : String(error) };
  }
  if (warmup.exitCode !== 0) {
    const output = warmup.output.trimEnd();
    write(`FAIL TypeScript compiler warm-up${output ? `\n${output}` : ""}`);
    write("typecheck: compiler warm-up failed; no targets were started");
    return { passed: 0, failed: 1, exitCode: 1 };
  }

  const results: Array<{ target: TypecheckTarget; result: CommandResult; seconds: number } | undefined> = Array(
    targets.length,
  );
  let next = 0;

  const worker = async () => {
    while (next < targets.length) {
      const index = next++;
      const target = targets[index]!;
      const started = performance.now();
      let result: CommandResult;
      try {
        result = await commandRunner(target.command, join(rootDir, target.dir));
      } catch (error) {
        result = { exitCode: 1, output: error instanceof Error ? error.stack ?? error.message : String(error) };
      }
      const seconds = (performance.now() - started) / 1000;
      results[index] = { target, result, seconds };
      const status = `${result.exitCode === 0 ? "pass" : "FAIL"} ${target.dir} (${seconds.toFixed(2)}s)`;
      const output = result.output.trimEnd();
      write(result.exitCode === 0 || output.length === 0 ? status : `${status}\n${output}`);
    }
  };

  await Promise.all(Array.from({ length: Math.min(jobs, targets.length) }, worker));

  const completed = results.map((result) => result!);
  const failures = completed.filter(({ result }) => result.exitCode !== 0);
  const passed = completed.length - failures.length;
  const failedDirs = failures.map(({ target }) => target.dir);
  write(
    `typecheck: ${passed} passed, ${failures.length} failed${
      failedDirs.length > 0 ? ` (${failedDirs.join(", ")})` : ""
    }`,
  );
  return { passed, failed: failures.length, exitCode: failures.length === 0 ? 0 : 1 };
}

export function parseJobs(args: readonly string[]): number {
  if (args.length === 0) return DEFAULT_JOBS;
  if (args.length !== 2 || args[0] !== "--jobs") throw new Error("usage: bun scripts/typecheck.ts [--jobs N]");
  const jobs = Number(args[1]);
  if (!Number.isInteger(jobs) || jobs < 1) throw new Error("usage: bun scripts/typecheck.ts [--jobs N]");
  return jobs;
}

if (import.meta.main) {
  try {
    const result = await runTypechecks(join(import.meta.dir, ".."), { jobs: parseJobs(process.argv.slice(2)) });
    process.exitCode = result.exitCode;
  } catch (error) {
    console.error(`typecheck: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
