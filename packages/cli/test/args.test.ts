import { describe, expect, test } from "bun:test";
import { MAX_FLEET_CONCURRENCY } from "@useagent/agent-client/fleet";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CliError } from "../src/errors";
import {
  type HelpRequest,
  isHelpRequest,
  parseAcpArgs,
  parseFanArgs,
  parseMcpArgs,
  parseRunArgs,
  parseStatusArgs,
  usageFor,
} from "../src/args";

function commandArgs<T extends object>(parsed: T | HelpRequest): T {
  if (isHelpRequest(parsed)) throw new Error("expected command args");
  return parsed;
}

describe("parseRunArgs", () => {
  test("reads the prompt plus engine/model/repeatable repo/watch", () => {
    const args = commandArgs(parseRunArgs([
      "do the thing",
      "--engine",
      "codex",
      "--model",
      "openai/gpt-5.6",
      "--repo",
      "acme/web",
      "--repo",
      "acme/api",
      "--watch",
    ]));
    expect(args).toEqual({
      prompt: "do the thing",
      engine: "codex",
      model: "openai/gpt-5.6",
      repos: ["acme/web", "acme/api"],
      watch: true,
    });
  });

  test("supports --flag=value and defaults watch to false", () => {
    const args = commandArgs(parseRunArgs(["hi", "--engine=claude"]));
    expect(args.engine).toBe("claude");
    expect(args.watch).toBe(false);
    expect(args.repos).toEqual([]);
  });

  test("throws on a missing prompt", () => {
    expect(() => parseRunArgs(["--engine", "codex"])).toThrow(CliError);
  });

  test("throws on an unknown flag and on a value flag given twice", () => {
    expect(() => parseRunArgs(["hi", "--bogus"])).toThrow(/unknown flag/);
    expect(() => parseRunArgs(["hi", "--engine", "a", "--engine", "b"])).toThrow(/only once/);
  });

  test("throws when a value flag has no value", () => {
    expect(() => parseRunArgs(["hi", "--engine"])).toThrow(/needs a value/);
  });

  test("returns help for exact -h and --help wherever they appear before --", () => {
    expect(parseRunArgs(["-h"])).toEqual({ help: true });
    expect(parseRunArgs(["--help"])).toEqual({ help: true });
    expect(parseRunArgs(["fix", "-h"])).toEqual({ help: true });
    expect(parseRunArgs(["--bogus", "--help"])).toEqual({ help: true });
    expect(() => parseRunArgs(["fix", "--help=anything"])).toThrow("unknown flag: --help");
    expect(commandArgs(parseRunArgs(["fix", "-h="])).prompt).toBe("fix -h=");
  });

  test("keeps every other dash token in the prompt, as before", () => {
    expect(commandArgs(parseRunArgs(["Explain", "-Wall"])).prompt).toBe("Explain -Wall");
    expect(
      commandArgs(
        parseRunArgs(["fix", "-w", "-abc", "-no-color", "-tasks.jsonl", "-", "-1", "-0.5"]),
      ).prompt,
    ).toBe("fix -w -abc -no-color -tasks.jsonl - -1 -0.5");
  });

  test("stops option parsing at --", () => {
    expect(commandArgs(parseRunArgs(["--", "fix", "-w", "-h"])).prompt).toBe("fix -w -h");
  });

  test("consumes help-looking and dash-prefixed value flag values", () => {
    expect(commandArgs(parseRunArgs(["fix", "--model", "-x"])).model).toBe("-x");
    expect(commandArgs(parseRunArgs(["fix", "--model", "-h"])).model).toBe("-h");
    expect(commandArgs(parseRunArgs(["fix", "--engine", "--help"])).engine).toBe("--help");
    expect(commandArgs(parseRunArgs(["fix", "--repo", "--help"])).repos).toEqual(["--help"]);
  });
});

describe("parseFanArgs", () => {
  test("defaults parallel to 6 and reads qc/out", () => {
    const args = commandArgs(
      parseFanArgs(["tasks.jsonl", "--qc", "check it", "--out", "results.jsonl"]),
    );
    expect(args).toEqual({ file: "tasks.jsonl", parallel: 6, qc: "check it", out: "results.jsonl" });
  });

  test("rejects parallelism above the fleet safety bound", () => {
    expect(() =>
      parseFanArgs(["tasks.jsonl", "--parallel", String(MAX_FLEET_CONCURRENCY + 1)]),
    ).toThrow(`between 1 and ${MAX_FLEET_CONCURRENCY}`);
  });

  test("parses a positive --parallel and rejects non-positive/non-integer", () => {
    expect(commandArgs(parseFanArgs(["t.jsonl", "--parallel", "3"])).parallel).toBe(3);
    expect(() => parseFanArgs(["t.jsonl", "--parallel", "0"])).toThrow(/integer between/);
    expect(() => parseFanArgs(["t.jsonl", "--parallel", "x"])).toThrow(/integer between/);
  });

  test("requires exactly one tasks file", () => {
    expect(() => parseFanArgs([])).toThrow(/needs a tasks file/);
    expect(() => parseFanArgs(["a.jsonl", "b.jsonl"])).toThrow(/single tasks file/);
  });

  test("returns help and keeps a dash-named tasks file, as before", () => {
    expect(parseFanArgs(["-h"])).toEqual({ help: true });
    expect(parseFanArgs(["--help"])).toEqual({ help: true });
    expect(commandArgs(parseFanArgs(["-tasks"])).file).toBe("-tasks");
    expect(() => parseFanArgs(["tasks.jsonl", "-w"])).toThrow(/single tasks file/);
  });

  test("consumes help-looking value flag values", () => {
    expect(commandArgs(parseFanArgs(["tasks.jsonl", "--qc", "--help"])).qc).toBe("--help");
    expect(commandArgs(parseFanArgs(["tasks.jsonl", "--out", "-h"])).out).toBe("-h");
    expect(() => parseFanArgs(["tasks.jsonl", "--parallel", "--help"])).toThrow(
      /integer between/,
    );
  });
});

describe("parseStatusArgs", () => {
  test("reads a single run id", () => {
    expect(parseStatusArgs(["run_1"])).toEqual({ runId: "run_1" });
  });
  test("requires exactly one run id", () => {
    expect(() => parseStatusArgs([])).toThrow(/needs a run id/);
    expect(() => parseStatusArgs(["a", "b"])).toThrow(/single run id/);
  });
  test("returns help and keeps other dash tokens as positionals, as before", () => {
    expect(parseStatusArgs(["-h"])).toEqual({ help: true });
    expect(parseStatusArgs(["--help"])).toEqual({ help: true });
    expect(() => parseStatusArgs(["run_1", "-w"])).toThrow(/single run id/);
  });
});

describe("parseMcpArgs", () => {
  test("returns help before -- and otherwise ignores args", () => {
    expect(parseMcpArgs([])).toEqual({});
    expect(parseMcpArgs(["-h"])).toEqual({ help: true });
    expect(parseMcpArgs(["--help"])).toEqual({ help: true });
    expect(parseMcpArgs(["extra"])).toEqual({});
    expect(parseMcpArgs(["-w"])).toEqual({});
    expect(parseMcpArgs(["--", "--help"])).toEqual({});
  });
});

describe("parseAcpArgs", () => {
  test("returns help before -- and otherwise ignores args", () => {
    expect(parseAcpArgs([])).toEqual({});
    expect(parseAcpArgs(["--help"])).toEqual({ help: true });
    expect(parseAcpArgs(["--", "--help"])).toEqual({});
  });
});

describe("CLI help", () => {
  const repoRoot = join(import.meta.dir, "..", "..", "..");
  const binPath = join(repoRoot, "packages", "cli", "src", "bin.ts");
  const { USEAGENT_API_KEY: _removed, ...envWithoutKey } = process.env;

  async function spawnCli(args: readonly string[]) {
    expect(await Bun.file(binPath).exists()).toBe(true);
    const cwd = await mkdtemp(join(tmpdir(), "useagent-cli-help-"));
    try {
      const child = Bun.spawn([process.execPath, binPath, ...args], {
        cwd,
        env: envWithoutKey,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      return { exitCode, stdout, stderr };
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }

  for (const [command, flag] of [
    ["run", "-h"],
    ["run", "--help"],
    ["fan", "-h"],
    ["status", "-h"],
    ["mcp", "-h"],
    ["acp", "-h"],
  ] as const) {
    test(`${command} ${flag} succeeds without an API key`, async () => {
      const result = await spawnCli([command, flag]);
      expect(result).toEqual({
        exitCode: 0,
        stdout: `${usageFor(command)}\n`,
        stderr: "",
      });
      if (command === "run") expect(result.stdout).toContain("USEAGENT_API_KEY");
    });
  }

  test("a dash word in the prompt reaches the API key check, as before", async () => {
    const result = await spawnCli(["run", "Explain", "-Wall"]);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("USEAGENT_API_KEY is not set");
    expect(result.stderr).not.toContain("unknown flag");
  });
});
