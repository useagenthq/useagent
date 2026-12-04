import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { tmpdir } from "node:os";
import { installPackage, packageInstallDirs, runInherited } from "./install-package";
import type { CommandRunner } from "./typecheck";

const tempRoots: string[] = [];

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "useagent-install-package-"));
  tempRoots.push(root);
  mkdirSync(join(root, "packages"));
  return root;
}

function addPackage(root: string, name: string, packageJson: Record<string, unknown> = {}): void {
  const dir = join(root, "packages", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name, ...packageJson }));
}

afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("packageInstallDirs", () => {
  test("returns a dependency chain in post-order", () => {
    const root = makeRoot();
    addPackage(root, "a", { dependencies: { b: "file:../b" } });
    addPackage(root, "b", { dependencies: { c: "file:../c" } });
    addPackage(root, "c");
    expect(packageInstallDirs(root, "a")).toEqual(["packages/c", "packages/b", "packages/a"]);
  });

  test("lists a shared diamond dependency once and before its dependent", () => {
    const root = makeRoot();
    addPackage(root, "a", { dependencies: { c: "file:../c", b: "file:../b" } });
    addPackage(root, "b", { dependencies: { c: "file:../c" } });
    addPackage(root, "c");
    expect(packageInstallDirs(root, "a")).toEqual(["packages/c", "packages/b", "packages/a"]);
  });

  test("includes a file dependency declared only in devDependencies", () => {
    const root = makeRoot();
    addPackage(root, "a", { devDependencies: { b: "file:../b" } });
    addPackage(root, "b");
    expect(packageInstallDirs(root, "a")).toEqual(["packages/b", "packages/a"]);
  });

  test("includes file dependencies from optionalDependencies and peerDependencies", () => {
    const root = makeRoot();
    addPackage(root, "a", {
      optionalDependencies: { b: "file:../b" },
      peerDependencies: { c: "file:../c" },
    });
    addPackage(root, "b");
    addPackage(root, "c");
    expect(packageInstallDirs(root, "a")).toEqual(["packages/b", "packages/c", "packages/a"]);
  });

  test("ignores npm-version dependencies", () => {
    const root = makeRoot();
    addPackage(root, "a", { dependencies: { external: "^1.2.3" } });
    expect(packageInstallDirs(root, "a")).toEqual(["packages/a"]);
  });

  test("reports a file dependency cycle", () => {
    const root = makeRoot();
    addPackage(root, "a", { dependencies: { b: "file:../b" } });
    addPackage(root, "b", { dependencies: { a: "file:../a" } });
    expect(() => packageInstallDirs(root, "a")).toThrow(
      "file: dependency cycle: packages/a -> packages/b -> packages/a",
    );
  });

  test("rejects an empty package name", () => {
    expect(() => packageInstallDirs(makeRoot(), "")).toThrow('invalid package name: ""');
  });

  test("rejects dot as a package name", () => {
    expect(() => packageInstallDirs(makeRoot(), ".")).toThrow('invalid package name: "."');
  });

  test("rejects dot-dot as a package name", () => {
    expect(() => packageInstallDirs(makeRoot(), "..")).toThrow('invalid package name: ".."');
  });

  test("rejects a parent path as a package name", () => {
    expect(() => packageInstallDirs(makeRoot(), "../x")).toThrow("invalid package name");
  });

  test("rejects a nested path as a package name", () => {
    expect(() => packageInstallDirs(makeRoot(), "a/b")).toThrow("invalid package name");
  });

  test("rejects a backslash path as a package name", () => {
    expect(() => packageInstallDirs(makeRoot(), "a\\b")).toThrow("invalid package name");
  });

  test("reports a missing named package", () => {
    expect(() => packageInstallDirs(makeRoot(), "missing")).toThrow(
      "package.json is missing for package missing: packages/missing/package.json",
    );
  });

  test("reports a file target without package.json", () => {
    const root = makeRoot();
    addPackage(root, "a", { dependencies: { b: "file:../b" } });
    mkdirSync(join(root, "packages", "b"));
    expect(() => packageInstallDirs(root, "a")).toThrow(
      "file: dependency target has no package.json: packages/b/package.json",
    );
  });

  test("rejects a file target outside packages", () => {
    const root = makeRoot();
    addPackage(root, "a", { dependencies: { outside: "file:../../outside" } });
    mkdirSync(join(root, "outside"));
    writeFileSync(join(root, "outside", "package.json"), "{}");
    expect(() => packageInstallDirs(root, "a")).toThrow(
      "file: dependency from packages/a resolves outside packages/: file:../../outside",
    );
  });

  test("rejects file:.. when it resolves to packages itself", () => {
    const root = makeRoot();
    addPackage(root, "a", { dependencies: { packages: "file:.." } });
    expect(() => packageInstallDirs(root, "a")).toThrow(
      "file: dependency from packages/a resolves outside packages/: file:..",
    );
  });

  test("rejects file:../.. when it resolves to the repository root", () => {
    const root = makeRoot();
    addPackage(root, "a", { dependencies: { root: "file:../.." } });
    expect(() => packageInstallDirs(root, "a")).toThrow(
      "file: dependency from packages/a resolves outside packages/: file:../..",
    );
  });

  test("throws when the named package has malformed package.json", () => {
    const root = makeRoot();
    addPackage(root, "a");
    writeFileSync(join(root, "packages", "a", "package.json"), "{ invalid json");
    expect(() => packageInstallDirs(root, "a")).toThrow();
  });
});

describe("installPackage", () => {
  test("runs each install sequentially in dependency order", async () => {
    const root = makeRoot();
    addPackage(root, "a", { dependencies: { b: "file:../b" } });
    addPackage(root, "b", { dependencies: { c: "file:../c" } });
    addPackage(root, "c");
    const calls: Array<{ command: readonly string[]; cwd: string }> = [];
    const lines: string[] = [];
    const runner: CommandRunner = async (command, cwd) => {
      calls.push({ command, cwd });
      return { exitCode: 0, output: "" };
    };

    expect(await installPackage(root, "a", { commandRunner: runner, write: (line) => lines.push(line) })).toBe(0);
    expect(calls).toEqual(
      ["packages/c", "packages/b", "packages/a"].map((dir) => ({
        command: ["bun", "install", "--frozen-lockfile"],
        cwd: join(root, dir),
      })),
    );
    expect(lines).toEqual(["install packages/c", "install packages/b", "install packages/a"]);
  });

  test("stops at the first failed install and writes its output", async () => {
    const root = makeRoot();
    addPackage(root, "a", { dependencies: { b: "file:../b" } });
    addPackage(root, "b", { dependencies: { c: "file:../c" } });
    addPackage(root, "c");
    const calls: string[] = [];
    const lines: string[] = [];
    const runner: CommandRunner = async (_command, cwd) => {
      calls.push(relative(root, cwd));
      return relative(root, cwd) === join("packages", "b")
        ? { exitCode: 7, output: "install b failed\n" }
        : { exitCode: 0, output: "" };
    };

    expect(await installPackage(root, "a", { commandRunner: runner, write: (line) => lines.push(line) })).toBe(7);
    expect(calls).toEqual(["packages/c", "packages/b"]);
    expect(lines).toEqual(["install packages/c", "install packages/b", "install b failed"]);
  });

  test("returns a failed runner exit code without writing an empty output line", async () => {
    const root = makeRoot();
    addPackage(root, "a", { dependencies: { b: "file:../b" } });
    addPackage(root, "b", { dependencies: { c: "file:../c" } });
    addPackage(root, "c");
    const lines: string[] = [];
    const runner: CommandRunner = async (_command, cwd) => ({
      exitCode: relative(root, cwd) === join("packages", "b") ? 9 : 0,
      output: "",
    });

    expect(await installPackage(root, "a", { commandRunner: runner, write: (line) => lines.push(line) })).toBe(9);
    expect(lines).toEqual(["install packages/c", "install packages/b"]);
  });

  test("rejects with the runner error when the runner throws, by contract", async () => {
    const root = makeRoot();
    addPackage(root, "a");
    const runnerError = new Error("runner exploded");
    const runner: CommandRunner = async () => {
      throw runnerError;
    };

    await expect(installPackage(root, "a", { commandRunner: runner, write: () => {} })).rejects.toBe(runnerError);
  });
});

describe("runInherited", () => {
  test("returns zero for a successful real command", async () => {
    expect(await runInherited([process.execPath, "--version"], import.meta.dir)).toEqual({ exitCode: 0, output: "" });
  });

  test("returns the exit code for a failed real command", async () => {
    expect(await runInherited([process.execPath, "-e", "process.exit(3)"], import.meta.dir)).toEqual({
      exitCode: 3,
      output: "",
    });
  });
});

describe("repository package graph", () => {
  const repoRoot = resolve(import.meta.dir, "..");

  test("covers every real package and every direct file dependency", () => {
    const packagesDir = join(repoRoot, "packages");
    expect(existsSync(packagesDir)).toBe(true);
    const packageNames = readdirSync(packagesDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && existsSync(join(packagesDir, entry.name, "package.json")))
      .map((entry) => entry.name)
      .sort();
    expect(packageNames.length).toBeGreaterThanOrEqual(13);

    for (const name of packageNames) {
      const packageJsonPath = join(packagesDir, name, "package.json");
      expect(existsSync(packageJsonPath)).toBe(true);
      const packageJson = JSON.parse(readFileSync(packageJsonPath, "utf8")) as Record<
        string,
        Record<string, string> | undefined
      >;
      const dirs = packageInstallDirs(repoRoot, name);
      expect(dirs.at(-1)).toBe(`packages/${name}`);
      for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
        for (const specifier of Object.values(packageJson[field] ?? {})) {
          if (specifier.startsWith("file:")) {
            const linkedDir = resolve(packagesDir, name, specifier.slice("file:".length));
            expect(dirs).toContain(relative(repoRoot, linkedDir));
          }
        }
      }
    }
  });

  test("has the expected install order for representative real packages", () => {
    expect(packageInstallDirs(repoRoot, "cli")).toEqual([
      "packages/agent-harness",
      "packages/artifact-workspace",
      "packages/agent-client",
      "packages/cli",
    ]);
    expect(packageInstallDirs(repoRoot, "sandbox-local")).toEqual([
      "packages/runner-protocol",
      "packages/sandbox-contract",
      "packages/sandbox-local",
    ]);
    expect(packageInstallDirs(repoRoot, "agent-harness")).toEqual(["packages/agent-harness"]);
  });

  test("wires the package-test job to the selective installer", () => {
    const workflowPath = join(repoRoot, ".github", "workflows", "ci.yml");
    expect(existsSync(workflowPath)).toBe(true);
    const workflow = readFileSync(workflowPath, "utf8");
    expect(workflow.length).toBeGreaterThan(0);
    const match = workflow.match(/^  package-test:\r?\n[\s\S]*?(?=^  [a-zA-Z0-9_-]+:\r?\n)/m);
    expect(match).not.toBeNull();
    const packageTestJob = match![0];
    expect(packageTestJob).toContain("run: bun scripts/install-package.ts ${{ matrix.package }}");
    expect(packageTestJob).not.toContain("for p in packages/*/");
  });

  test("prints usage and exits two when the CLI argument is missing", async () => {
    const scriptPath = join(repoRoot, "scripts", "install-package.ts");
    const cwd = makeRoot();
    expect(existsSync(scriptPath)).toBe(true);
    const child = Bun.spawn(["bun", scriptPath], { cwd, stdout: "pipe", stderr: "pipe" });
    const [stderr, exitCode] = await Promise.all([new Response(child.stderr).text(), child.exited]);
    expect(exitCode).toBe(2);
    expect(stderr.trim()).toBe("usage: bun scripts/install-package.ts <package>");
  });

  test("prints an install-package error and exits one for a missing real package", async () => {
    const scriptPath = join(repoRoot, "scripts", "install-package.ts");
    const cwd = makeRoot();
    expect(existsSync(scriptPath)).toBe(true);
    const child = Bun.spawn(["bun", scriptPath, "no-such-package-xyz"], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stderr, exitCode] = await Promise.all([new Response(child.stderr).text(), child.exited]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("install-package:");
  });

  test("prints usage and exits two when the CLI has an extra argument", async () => {
    const scriptPath = join(repoRoot, "scripts", "install-package.ts");
    expect(existsSync(scriptPath)).toBe(true);
    const child = Bun.spawn([process.execPath, scriptPath, "agent-harness", "extra"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stderr, exitCode] = await Promise.all([new Response(child.stderr).text(), child.exited]);
    expect(exitCode).toBe(2);
    expect(stderr.trim()).toBe("usage: bun scripts/install-package.ts <package>");
  });
});
