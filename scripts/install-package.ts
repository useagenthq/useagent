import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { CommandRunner } from "./typecheck";

const dependencyFields = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"] as const;

interface PackageJson {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

export const runInherited: CommandRunner = async (command, cwd) => {
  const child = Bun.spawn([...command], {
    cwd,
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
  });
  return { exitCode: await child.exited, output: "" };
};

export function packageInstallDirs(rootDir: string, packageName: string): string[] {
  if (packageName.length === 0 || packageName === "." || packageName === ".." || /[\\/]/.test(packageName)) {
    throw new Error(`invalid package name: ${JSON.stringify(packageName)}`);
  }

  const root = resolve(rootDir);
  const packagesDir = join(root, "packages");
  const packageDir = join(packagesDir, packageName);
  const packageJsonPath = join(packageDir, "package.json");
  if (!existsSync(packageJsonPath)) {
    throw new Error(`package.json is missing for package ${packageName}: packages/${packageName}/package.json`);
  }

  const visited = new Set<string>();
  const inProgress = new Set<string>();
  const pathStack: string[] = [];
  const ordered: string[] = [];

  const visit = (dir: string) => {
    if (visited.has(dir)) return;
    if (inProgress.has(dir)) {
      const cycleStart = pathStack.indexOf(dir);
      const cycle = [...pathStack.slice(cycleStart), dir]
        .map((cycleDir) => relative(root, cycleDir).split(sep).join("/"))
        .join(" -> ");
      throw new Error(`file: dependency cycle: ${cycle}`);
    }
    inProgress.add(dir);
    pathStack.push(dir);

    const manifestPath = join(dir, "package.json");
    const packageJson = JSON.parse(readFileSync(manifestPath, "utf8")) as PackageJson;
    const linkedDirs = new Set<string>();
    for (const field of dependencyFields) {
      for (const specifier of Object.values(packageJson[field] ?? {})) {
        if (!specifier.startsWith("file:")) continue;
        const linkedDir = resolve(dir, specifier.slice("file:".length));
        const fromPackages = relative(packagesDir, linkedDir);
        if (fromPackages === "" || fromPackages === ".." || fromPackages.startsWith(`..${sep}`) || isAbsolute(fromPackages)) {
          throw new Error(`file: dependency from ${relative(root, dir)} resolves outside packages/: ${specifier}`);
        }
        if (!existsSync(join(linkedDir, "package.json"))) {
          throw new Error(`file: dependency target has no package.json: ${relative(root, linkedDir)}/package.json`);
        }
        linkedDirs.add(linkedDir);
      }
    }

    for (const linkedDir of [...linkedDirs].sort()) visit(linkedDir);
    pathStack.pop();
    inProgress.delete(dir);
    visited.add(dir);
    ordered.push(relative(root, dir).split(sep).join("/"));
  };

  visit(packageDir);
  return ordered;
}

export async function installPackage(
  rootDir: string,
  packageName: string,
  options: {
    commandRunner?: CommandRunner;
    write?: (line: string) => void;
  } = {},
): Promise<number> {
  const commandRunner = options.commandRunner ?? runInherited;
  const write = options.write ?? console.log;
  for (const dir of packageInstallDirs(rootDir, packageName)) {
    write(`install ${dir}`);
    const result = await commandRunner(["bun", "install", "--frozen-lockfile"], join(rootDir, dir));
    if (result.exitCode !== 0) {
      const output = result.output.trimEnd();
      if (output.length > 0) write(output);
      return result.exitCode;
    }
  }
  return 0;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length !== 1) {
    console.error("usage: bun scripts/install-package.ts <package>");
    process.exitCode = 2;
  } else {
    try {
      process.exitCode = await installPackage(join(import.meta.dir, ".."), args[0]!);
    } catch (error) {
      console.error(`install-package: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
  }
}
