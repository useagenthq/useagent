import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { availableParallelism, tmpdir } from "node:os";
import {
  DEFAULT_JOBS,
  discoverTypecheckTargets,
  parseJobs,
  runCommand,
  runTypechecks,
  type CommandRunner,
} from "./typecheck";

const tempRoots: string[] = [];

function makeRoot(packages: Record<string, string | undefined> = { alpha: "true" }): string {
  const root = mkdtempSync(join(tmpdir(), "useagent-typecheck-"));
  tempRoots.push(root);
  for (const [dir, script] of [["frontend", "true"], ["backend", "true"]] as const) {
    mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(join(root, dir, "package.json"), JSON.stringify({ scripts: { typecheck: script } }));
  }
  mkdirSync(join(root, "packages"));
  for (const [name, script] of Object.entries(packages)) {
    mkdirSync(join(root, "packages", name));
    const scripts = script === undefined ? {} : { typecheck: script };
    writeFileSync(join(root, "packages", name, "package.json"), JSON.stringify({ scripts }));
  }
  return root;
}

afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("root typecheck runner", () => {
  test("reports each failure and its output as one block, then names failed directories", async () => {
    const root = makeRoot({ alpha: "echo alpha-error >&2; exit 1", beta: "echo beta-error; exit 1" });
    const lines: string[] = [];
    const runner: CommandRunner = async (command, cwd) => {
      if (command.at(-1) === "--version") return { exitCode: 0, output: "Version 5.9.3\n" };
      if (cwd.endsWith("/packages/alpha")) return { exitCode: 1, output: "$ alpha\nalpha-error\n" };
      if (cwd.endsWith("/packages/beta")) return { exitCode: 1, output: "$ beta\nbeta-error\n" };
      return { exitCode: 0, output: "" };
    };
    const result = await runTypechecks(root, { commandRunner: runner, write: (line) => lines.push(line) });
    const output = lines.join("\n");

    expect(result.exitCode).toBe(1);
    expect(lines.find((line) => line.startsWith("FAIL packages/alpha ("))).toContain("\n$ alpha\nalpha-error");
    expect(lines.find((line) => line.startsWith("FAIL packages/beta ("))).toContain("\n$ beta\nbeta-error");
    expect(output).toContain("typecheck: 2 passed, 2 failed (packages/alpha, packages/beta)");
  });

  test("warms the pinned compiler first and alone", async () => {
    const root = makeRoot({ alpha: "true", beta: "true" });
    const calls: Array<{ command: readonly string[]; cwd: string }> = [];
    let warm = false;
    let targetsInFlight = 0;
    const runner: CommandRunner = async (command, cwd) => {
      calls.push({ command, cwd });
      if (calls.length === 1) {
        expect(targetsInFlight).toBe(0);
        await Bun.sleep(5);
        warm = true;
        return { exitCode: 0, output: "Version 5.9.3\n" };
      }
      expect(warm).toBe(true);
      targetsInFlight++;
      await Bun.sleep(5);
      targetsInFlight--;
      return { exitCode: 0, output: "" };
    };

    await runTypechecks(root, { jobs: 4, commandRunner: runner, write: () => {} });

    expect(calls[0]).toEqual({
      command: ["bunx", "-p", "typescript@5.9.3", "tsc", "--version"],
      cwd: root,
    });
  });

  test("stops and reports a compiler warm-up failure", async () => {
    const root = makeRoot({ alpha: "true", beta: "true" });
    const calls: Array<{ command: readonly string[]; cwd: string }> = [];
    const lines: string[] = [];
    const runner: CommandRunner = async (command, cwd) => {
      calls.push({ command, cwd });
      return { exitCode: 1, output: "bunx could not prepare TypeScript\n" };
    };

    const result = await runTypechecks(root, { commandRunner: runner, write: (line) => lines.push(line) });

    expect(result).toEqual({ passed: 0, failed: 1, exitCode: 1 });
    expect(calls).toHaveLength(1);
    expect(lines).toEqual([
      "FAIL TypeScript compiler warm-up\nbunx could not prepare TypeScript",
      "typecheck: compiler warm-up failed; no targets were started",
    ]);
  });

  test("stops and reports when the compiler warm-up runner throws", async () => {
    const root = makeRoot({ alpha: "true", beta: "true" });
    const calls: string[] = [];
    const lines: string[] = [];
    const runner: CommandRunner = async (_command, cwd) => {
      calls.push(cwd);
      throw new Error("warm-up runner exploded");
    };

    const result = await runTypechecks(root, { commandRunner: runner, write: (line) => lines.push(line) });

    expect(result).toEqual({ passed: 0, failed: 1, exitCode: 1 });
    expect(calls).toEqual([root]);
    expect(lines[0]).toStartWith("FAIL TypeScript compiler warm-up\n");
    expect(lines[0]).toContain("warm-up runner exploded");
    expect(lines[1]).toBe("typecheck: compiler warm-up failed; no targets were started");
  });

  test("reports a target runner exception as that target's failure and exits one", async () => {
    const root = makeRoot();
    const lines: string[] = [];
    const runner: CommandRunner = async (command, cwd) => {
      if (command.at(-1) === "--version") return { exitCode: 0, output: "Version 5.9.3\n" };
      if (cwd.endsWith("/backend")) throw new Error("backend runner exploded");
      return { exitCode: 0, output: "" };
    };

    const result = await runTypechecks(root, { commandRunner: runner, write: (line) => lines.push(line) });

    expect(result).toEqual({ passed: 2, failed: 1, exitCode: 1 });
    const failure = lines.find((line) => line.startsWith("FAIL backend ("));
    expect(failure).toContain("backend runner exploded");
    expect(lines.at(-1)).toBe("typecheck: 2 passed, 1 failed (backend)");
  });

  test("runs a newly added package in sorted discovery order", async () => {
    const root = makeRoot({ zebra: "true", alpha: "true" });
    expect(discoverTypecheckTargets(root).map(({ dir }) => dir)).toEqual([
      "frontend",
      "backend",
      "packages/alpha",
      "packages/zebra",
    ]);

    const calledDirs: string[] = [];
    const runner: CommandRunner = async (command, cwd) => {
      if (command.at(-1) !== "--version") calledDirs.push(cwd.slice(root.length + 1));
      return { exitCode: 0, output: "" };
    };
    await runTypechecks(root, { jobs: 1, commandRunner: runner, write: () => {} });
    expect(calledDirs).toEqual(["frontend", "backend", "packages/alpha", "packages/zebra"]);
  });

  test("skips a packages child without package.json", () => {
    const root = makeRoot();
    mkdirSync(join(root, "packages", "not-a-package"));
    expect(discoverTypecheckTargets(root).map(({ dir }) => dir)).not.toContain("packages/not-a-package");
  });

  test("uses pinned tsc when a target has no typecheck script", async () => {
    const root = makeRoot({ alpha: undefined });
    const calls: Array<{ command: readonly string[]; cwd: string }> = [];
    const runner: CommandRunner = async (command, cwd) => {
      calls.push({ command, cwd });
      return { exitCode: 0, output: "" };
    };
    await runTypechecks(root, { commandRunner: runner, write: () => {} });

    const alpha = calls.find(({ cwd }) => cwd.endsWith("/packages/alpha"));
    expect(alpha?.command).toEqual(["bunx", "-p", "typescript@5.9.3", "tsc", "--noEmit"]);
  });

  test("fails loudly for a missing packages directory", () => {
    const root = makeRoot();
    rmSync(join(root, "packages"), { recursive: true });
    expect(() => discoverTypecheckTargets(root)).toThrow("required directory is missing: packages");
  });

  test("fails loudly for missing required app package.json files", () => {
    for (const dir of ["frontend", "backend"]) {
      const root = makeRoot();
      rmSync(join(root, dir, "package.json"));
      expect(() => discoverTypecheckTargets(root)).toThrow(`required package.json is missing: ${dir}/package.json`);
    }
  });

  test("fails loudly when no packages are found", () => {
    const root = makeRoot();
    rmSync(join(root, "packages", "alpha"), { recursive: true });
    expect(() => discoverTypecheckTargets(root)).toThrow("no packages with package.json found under packages/");
  });

  test("never exceeds the concurrency limit", async () => {
    const root = makeRoot({ alpha: "true", beta: "true", gamma: "true", delta: "true", epsilon: "true" });
    let inFlight = 0;
    let peak = 0;
    const runner: CommandRunner = async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await Bun.sleep(10);
      inFlight--;
      return { exitCode: 0, output: "" };
    };
    await runTypechecks(root, { jobs: 3, commandRunner: runner, write: () => {} });
    expect(peak).toBe(3);
  });

  test("rejects invalid concurrency limits", async () => {
    const root = makeRoot();
    const runner: CommandRunner = async () => ({ exitCode: 0, output: "" });
    for (const jobs of [0, 1.5, Number.NaN]) {
      await expect(runTypechecks(root, { jobs, commandRunner: runner, write: () => {} })).rejects.toThrow(
        "jobs must be a positive integer",
      );
    }
  });

  test("prints only the FAIL line for a failing target with empty output", async () => {
    const root = makeRoot();
    const lines: string[] = [];
    const runner: CommandRunner = async (command, cwd) => {
      if (command.at(-1) === "--version") return { exitCode: 0, output: "Version 5.9.3\n" };
      return { exitCode: cwd.endsWith("/backend") ? 1 : 0, output: "" };
    };

    await runTypechecks(root, { commandRunner: runner, write: (line) => lines.push(line) });

    const failure = lines.find((line) => line.startsWith("FAIL backend ("));
    expect(failure).toMatch(/^FAIL backend \([0-9]+\.[0-9]{2}s\)$/);
  });

  test("captures stderr before stdout", async () => {
    const result = await runCommand(
      ["bun", "-e", "process.stdout.write('stdout'); process.stderr.write('stderr')"],
      import.meta.dir,
    );
    expect(result).toEqual({ exitCode: 0, output: "stderrstdout" });
  });

  test("defaults to available CPU parallelism capped between one and four", () => {
    expect(DEFAULT_JOBS).toBe(Math.max(1, Math.min(4, availableParallelism())));
  });

  test("parses CLI jobs arguments and rejects malformed input with usage", () => {
    expect(parseJobs([])).toBe(DEFAULT_JOBS);
    expect(parseJobs(["--jobs", "2"])).toBe(2);
    for (const args of [["--jobs"], ["--threads", "2"], ["--jobs", "bad"], ["--jobs", "0"]]) {
      expect(() => parseJobs(args)).toThrow("usage: bun scripts/typecheck.ts [--jobs N]");
    }
  });
});
