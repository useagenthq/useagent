#!/usr/bin/env bun
// The `useagent` entry point: pick a command, parse its args (pure), build the client
// from env, and run. Every failure funnels through CliError -> a terse stderr line + the
// right exit code. `mcp` connects over stdio and keeps the process alive for the client.

import process from "node:process";
import { readFile, writeFile } from "node:fs/promises";
import { toCliError } from "./errors";
import {
  USAGE,
  isHelpRequest,
  parseAcpArgs,
  parseFanArgs,
  parseMcpArgs,
  parseRunArgs,
  parseStatusArgs,
  usageFor,
} from "./args";
import { clientFromEnv, resolveBaseUrl, resolveConfig } from "./config";
import { fanCommand, runCommand, statusCommand, type CommandIO } from "./commands";
import { runMcpServer } from "./mcp";
import { createHerdrRunStatusSink, createRunStatusIntegration } from "./herdr";
import { createRexRunStatusSink } from "./rex";
import { acpAgentFromEnv, runAcpServer } from "./acp";

function printHelp(command: Parameters<typeof usageFor>[0], io: CommandIO): number {
  io.out(usageFor(command));
  return 0;
}

async function main(argv: readonly string[]): Promise<number> {
  const [command, ...rest] = argv;
  const io: CommandIO = {
    out: (line) => void process.stdout.write(`${line}\n`),
    err: (line) => void process.stderr.write(`${line}\n`),
    readFile: (path) => readFile(path, "utf8"),
    writeFile: (path, data) => writeFile(path, data, "utf8"),
  };

  switch (command) {
    case "run": {
      const args = parseRunArgs(rest);
      if (isHelpRequest(args)) return printHelp(command, io);
      const client = clientFromEnv(process.env);
      const integration = args.watch
        ? createRunStatusIntegration(
            [
              createHerdrRunStatusSink(process.env),
              createRexRunStatusSink(process.env, { stderr: process.stderr, stdout: process.stdout }),
            ].filter((sink) => sink !== null),
            { baseUrl: client.baseUrl, apiKey: resolveConfig(process.env).apiKey },
          )
        : null;
      return runCommand(client, args, io, integration);
    }
    case "fan": {
      const args = parseFanArgs(rest);
      if (isHelpRequest(args)) return printHelp(command, io);
      return fanCommand(clientFromEnv(process.env), args, io);
    }
    case "status": {
      const args = parseStatusArgs(rest);
      if (isHelpRequest(args)) return printHelp(command, io);
      return statusCommand(clientFromEnv(process.env), args, io);
    }
    case "mcp": {
      const args = parseMcpArgs(rest);
      if (isHelpRequest(args)) return printHelp(command, io);
      await runMcpServer(clientFromEnv(process.env));
      // The stdio transport owns the process lifetime; never resolve so we do not exit
      // out from under the connected client (the process ends when stdin closes).
      return new Promise<number>(() => {});
    }
    case "acp": {
      const args = parseAcpArgs(rest);
      if (isHelpRequest(args)) return printHelp(command, io);
      await runAcpServer(acpAgentFromEnv(process.env));
      return 0;
    }
    case "help":
    case "--help":
    case "-h":
      io.out(USAGE);
      return 0;
    case undefined:
      io.err(USAGE);
      return 2;
    default:
      io.err(`unknown command: ${command}\n\n${USAGE}`);
      return 2;
  }
}

main(process.argv.slice(2))
  .then((code) => process.exit(code))
  .catch((error: unknown) => {
    const failure = toCliError(error, resolveBaseUrl(process.env));
    process.stderr.write(`error: ${failure.message}\n`);
    process.exit(failure.exitCode);
  });
