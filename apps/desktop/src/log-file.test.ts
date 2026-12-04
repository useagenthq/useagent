import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import {
  afterSingleInstanceLock,
  createLogFileWriter,
  createMainProcessFailureReporter,
  formatLogEntry,
  handleStartupFailure,
  mirrorConsoleToFile,
  redactLogText,
  registerMainProcessFailureMonitor,
  shouldRotateLog,
  type LogFileSystem,
} from "./log-file";

async function beforeDeadline<T>(promise: Promise<T>, onTimeout?: () => void): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timeout = setTimeout(() => {
          onTimeout?.();
          reject(new Error("test deadline exceeded"));
        }, 2_000);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

describe("desktop log redaction", () => {
  test("removes every supported secret pattern and leaves ordinary text alone", () => {
    const cases = [
      ["Bearer bearer-secret", "Bearer [REDACTED]"],
      ["Authorization: Basic dXNlcjpwYXNz", "Authorization: [REDACTED]"],
      ["Cookie: theme=dark; private=value", "Cookie: [REDACTED]"],
      ["better-auth.session_token=session-secret; Path=/", "better-auth.session_token=[REDACTED]; Path=/"],
      ["__Secure-better-auth.session_data=session-data", "__Secure-better-auth.session_data=[REDACTED]"],
      ["https://app.example/callback?token=one&code=two&access_token=three&refresh_token=four&key=five#done", "https://app.example/callback?token=[REDACTED]&code=[REDACTED]&access_token=[REDACTED]&refresh_token=[REDACTED]&key=five#done"],
      ["uart_rn_01HZX.s3cr3t-value_9", "[REDACTED]"],
      ["eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEifQ.signature_value", "[REDACTED]"],
    ];
    for (const [input, output] of cases) expect(redactLogText(input!)).toBe(output!);
    expect(redactLogText("Runner connected with 2 sandboxes.")).toBe("Runner connected with 2 sandboxes.");
  });

  test("redacts errors, non-string values and sensitive object properties", () => {
    const circular: { token: string; self?: unknown } = { token: "circular-secret" };
    circular.self = circular;
    const entry = formatLogEntry(
      "error",
      [new Error("Bearer error-secret"), { token: "object-secret", count: 2 }, circular, 3, true],
      new Date("2026-12-03T12:34:56.789Z"),
    );
    expect(entry).toStartWith("2026-12-03T12:34:56.789Z ERROR ");
    expect(entry).toContain("Bearer [REDACTED]");
    expect(entry).toContain("token: [REDACTED]");
    expect(entry).toContain("count: 2");
    expect(entry).toContain(" 3 true");
    expect(entry).not.toContain("error-secret");
    expect(entry).not.toContain("object-secret");
    expect(entry).not.toContain("circular-secret");
    expect(entry.split("\n")).toHaveLength(2);
  });

  test("redacts mixed-case names and encoded query values", () => {
    expect(redactLogText("authorization=Bearer MixedSecret")).toBe("authorization=[REDACTED]");
    expect(redactLogText("https://example.test/?ACCESS_TOKEN=a%2Fb%3Dc&KEY="))
      .toBe("https://example.test/?ACCESS_TOKEN=[REDACTED]&KEY=");
    expect(redactLogText("token=plain-secret")).toBe("token=[REDACTED]");
    expect(redactLogText('{"Authorization":"Basic json-secret","token":"json-token","ok":true}'))
      .not.toContain("json-secret");
    expect(redactLogText('{"Authorization":"Basic json-secret","token":"json-token","ok":true}'))
      .not.toContain("json-token");
  });

  test("redacts secret-bearing suffixes in property and assignment forms", () => {
    const names = [
      "sessionToken",
      "accessToken",
      "refresh_token",
      "refresh-token",
      "id_token",
      "runnerToken",
      "clientSecret",
      "client_secret",
      "client-secret",
      "password",
      "dbPassword",
      "database_password",
      "user-password",
      "DB_PASSWORD",
      "serviceApiKey",
      "service_api_key",
      "service-api-key",
    ];
    for (const name of names) {
      expect(redactLogText(`${name}: value`)).toBe(`${name}: [REDACTED]`);
      expect(redactLogText(`${name}=value`)).toBe(`${name}=[REDACTED]`);
      expect(redactLogText(`{"${name}":"value"}`)).toBe(`{"${name}":[REDACTED]}`);
    }
  });

  test("redacts secret-bearing URL query and fragment parameters", () => {
    expect(redactLogText("https://example.test/?x=1&sessionToken=one#client_secret=two&service-api-key=three"))
      .toBe("https://example.test/?x=1&sessionToken=[REDACTED]#client_secret=[REDACTED]&service-api-key=[REDACTED]");
    expect(redactLogText("https://example.test/#password=one&runnerToken=two"))
      .toBe("https://example.test/#password=[REDACTED]&runnerToken=[REDACTED]");
    expect(redactLogText("https://example.test/?dbPassword=one&database_password=two#user-password=three&DB_PASSWORD=four"))
      .toBe("https://example.test/?dbPassword=[REDACTED]&database_password=[REDACTED]#user-password=[REDACTED]&DB_PASSWORD=[REDACTED]");
  });

  test("redacts code only in URL parameters and keeps ordinary code and key text", () => {
    expect(redactLogText("https://example.test/?code=one&x=2#code=three"))
      .toBe("https://example.test/?code=[REDACTED]&x=2#code=[REDACTED]");
    expect(redactLogText("code: 'ECONNREFUSED'")).toBe("code: 'ECONNREFUSED'");
    expect(redactLogText("exit code: 1")).toBe("exit code: 1");
    expect(redactLogText("code=ENOTFOUND")).toBe("code=ENOTFOUND");
    expect(redactLogText("key: ordinary")).toBe("key: ordinary");
    expect(redactLogText("key=ordinary")).toBe("key=ordinary");
  });

  test("removes unquoted authorization and cookie values through the line end", () => {
    const input = "Authorization: Digest username=user, realm=private, nonce=secret\nCookie=session=private, theme=dark\nkept";
    expect(redactLogText(input)).toBe("Authorization: [REDACTED]\nCookie=[REDACTED]\nkept");
  });

  test("uses a safe value when inspection fails", () => {
    const broken = { [inspect.custom](): string { throw new Error("do not log uart_runner.secret"); } };
    expect(formatLogEntry("warn", [broken], new Date("2026-12-03T00:00:00.000Z")))
      .toBe("2026-12-03T00:00:00.000Z WARN [Unserializable]\n");
  });

  test("bounds a multibyte entry and rejects an unusable byte limit", () => {
    const entry = formatLogEntry("info", ["🙂".repeat(100)], new Date("2026-12-03T00:00:00.000Z"), 80);
    expect(Buffer.byteLength(entry)).toBeLessThanOrEqual(80);
    expect(entry).toEndWith(" [truncated]\n");
    expect(() => formatLogEntry("info", ["x"], new Date(), 5)).toThrow("The log entry byte limit is too small.");
  });
});

describe("desktop log file", () => {
  test("starts logging only for the process that owns the single-instance lock", () => {
    let starts = 0;
    const start = (): string => { starts += 1; return "started"; };
    expect(afterSingleInstanceLock(false, start)).toBeUndefined();
    expect(starts).toBe(0);
    expect(afterSingleInstanceLock(true, start)).toBe("started");
    expect(starts).toBe(1);
  });

  test("decides rotation at the configured boundary", () => {
    expect(shouldRotateLog(0, 101, 100)).toBe(false);
    expect(shouldRotateLog(60, 40, 100)).toBe(false);
    expect(shouldRotateLog(60, 41, 100)).toBe(true);
  });

  test("creates the directory and appends time-stamped entries", async () => {
    const directory = await mkdtemp(join(tmpdir(), "useagent-log-"));
    directories.push(directory);
    const file = join(directory, "nested", "main.log");
    const writer = createLogFileWriter(file, undefined, { now: () => new Date("2026-12-03T01:02:03.004Z") });
    expect(writer.prepare()).toBe(true);
    expect(writer.write("log", ["ready", { sandboxes: 1 }])).toBe(true);
    expect(writer.write("info", ["online"])).toBe(true);
    expect(existsSync(file)).toBe(true);
    expect(await readFile(file, "utf8")).toBe(
      "2026-12-03T01:02:03.004Z LOG 'ready' { sandboxes: 1 }\n" +
      "2026-12-03T01:02:03.004Z INFO 'online'\n",
    );
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  test("rotates once and replaces the previous old file", async () => {
    const directory = await mkdtemp(join(tmpdir(), "useagent-log-"));
    directories.push(directory);
    const file = join(directory, "main.log");
    await writeFile(file, "current entry\n");
    await writeFile(`${file}.old`, "older entry\n");
    const writer = createLogFileWriter(file, undefined, {
      maxBytes: 90,
      maxEntryBytes: 80,
      now: () => new Date("2026-12-03T01:02:03.004Z"),
    });
    expect(writer.write("warn", ["x".repeat(100)])).toBe(true);
    expect(existsSync(`${file}.old`)).toBe(true);
    expect(await readFile(`${file}.old`, "utf8")).toBe("current entry\n");
    expect(existsSync(file)).toBe(true);
    const current = await readFile(file, "utf8");
    expect(Buffer.byteLength(current)).toBeLessThanOrEqual(80);
    expect(current).toEndWith(" [truncated]\n");
  });

  test("fails quietly when the directory or file cannot be read", () => {
    const missing = Object.assign(new Error("missing"), { code: "ENOENT" });
    const denied = Object.assign(new Error("denied"), { code: "EACCES" });
    const base = {
      appendFileSync: () => undefined,
      mkdirSync: () => undefined,
      renameSync: () => undefined,
      rmSync: () => undefined,
      statSync: () => { throw missing; },
    } as unknown as LogFileSystem;
    expect(createLogFileWriter("/logs/main.log", base).write("log", ["missing file"])).toBe(true);
    expect(createLogFileWriter("/logs/main.log", { ...base, mkdirSync: () => { throw denied; } }).prepare()).toBe(false);
    expect(createLogFileWriter("/logs/main.log", { ...base, mkdirSync: () => { throw denied; } }).write("log", ["blocked"])).toBe(false);
    expect(createLogFileWriter("/logs/main.log", { ...base, statSync: () => { throw denied; } }).write("log", ["blocked"])).toBe(false);
    expect(createLogFileWriter("/logs/main.log", { ...base, appendFileSync: () => { throw denied; } }).write("log", ["blocked"])).toBe(false);
  });

  test("prepares and stats once while tracking appended bytes in memory", () => {
    const calls = { mkdir: 0, stat: 0, append: 0 };
    const missing = Object.assign(new Error("missing"), { code: "ENOENT" });
    const fileSystem = {
      mkdirSync: () => { calls.mkdir += 1; },
      statSync: () => { calls.stat += 1; throw missing; },
      appendFileSync: () => { calls.append += 1; },
      rmSync: () => undefined,
      renameSync: () => undefined,
    } as unknown as LogFileSystem;
    const writer = createLogFileWriter("/logs/main.log", fileSystem, { maxBytes: 1_000 });
    expect(writer.prepare()).toBe(true);
    expect(writer.prepare()).toBe(true);
    expect(writer.write("log", ["one"])).toBe(true);
    expect(writer.write("log", ["two"])).toBe(true);
    expect(calls).toEqual({ mkdir: 1, stat: 1, append: 2 });
  });

  test("keeps appending and stops retrying after either rotation operation fails", () => {
    for (const failingOperation of ["remove", "rename"] as const) {
      const calls = { remove: 0, rename: 0, append: 0 };
      const denied = new Error("denied");
      const fileSystem = {
        mkdirSync: () => undefined,
        statSync: () => ({ size: 90 }),
        appendFileSync: () => { calls.append += 1; },
        rmSync: () => {
          calls.remove += 1;
          if (failingOperation === "remove") throw denied;
        },
        renameSync: () => {
          calls.rename += 1;
          if (failingOperation === "rename") throw denied;
        },
      } as unknown as LogFileSystem;
      const writer = createLogFileWriter("/logs/main.log", fileSystem, {
        maxBytes: 100,
        maxEntryBytes: 80,
        now: () => new Date("2026-12-03T01:02:03.004Z"),
      });
      expect(writer.write("warn", ["first"])).toBe(true);
      expect(writer.write("warn", ["second"])).toBe(true);
      expect(calls.append).toBe(2);
      expect(calls.remove).toBe(1);
      expect(calls.rename).toBe(failingOperation === "rename" ? 1 : 0);
    }
  });

  test("mirrors every console level and restores the original console", () => {
    const consoleCalls: string[] = [];
    const fileCalls: string[] = [];
    const target: Pick<Console, "log" | "info" | "warn" | "error"> = {
      log: (...values: unknown[]) => { consoleCalls.push(`log:${values.join(" ")}`); },
      info: (...values: unknown[]) => { consoleCalls.push(`info:${values.join(" ")}`); },
      warn: (...values: unknown[]) => { consoleCalls.push(`warn:${values.join(" ")}`); },
      error: (...values: unknown[]) => { consoleCalls.push(`error:${values.join(" ")}`); },
    };
    const originals = { ...target };
    const restore = mirrorConsoleToFile({ prepare: () => true, write: (level, values) => { fileCalls.push(`${level}:${values.join(" ")}`); return false; } }, target);
    target.log("one");
    target.info("two");
    target.warn("three");
    target.error("four");
    expect(consoleCalls).toEqual(["log:one", "info:two", "warn:three", "error:four"]);
    expect(fileCalls).toEqual(["log:one", "info:two", "warn:three", "error:four"]);
    restore();
    expect(target).toEqual(originals);
  });

  test("registers only the exception monitor and logs its error and origin", () => {
    const error = new Error("failure");
    const calls: unknown[][] = [];
    const failures = createMainProcessFailureReporter((...values) => calls.push(values));
    const registrations: Array<{ event: string; listener: (error: unknown, origin: string) => void }> = [];
    registerMainProcessFailureMonitor({
      on(event, listener) {
        registrations.push({ event, listener });
      },
    }, failures);
    expect(registrations.map(({ event }) => event)).toEqual(["uncaughtExceptionMonitor"]);
    expect(registrations.some(({ event }) => event === "uncaughtException")).toBe(false);
    expect(registrations.some(({ event }) => event === "unhandledRejection")).toBe(false);
    registrations[0]!.listener(error, "unhandledRejection");
    failures.startup(error);
    failures.update(error);
    expect(calls).toEqual([
      ["[desktop] UNCAUGHT_EXCEPTION", "unhandledRejection", error],
      ["[desktop] STARTUP_FAILED", error],
      ["[desktop:update] UPDATE_FAILED", error],
    ]);
  });

  test("keeps the runtime's non-zero exit for an unhandled rejection", async () => {
    const directory = await mkdtemp(join(tmpdir(), "useagent-failure-monitor-"));
    directories.push(directory);
    const build = await beforeDeadline(Bun.build({
      entrypoints: [join(import.meta.dir, "log-file.ts")],
      format: "cjs",
      outdir: directory,
      target: "node",
    }));
    expect(build.success).toBe(true);
    const helper = join(directory, "log-file.js");
    expect(existsSync(helper)).toBe(true);
    const script = `
      const { createMainProcessFailureReporter, registerMainProcessFailureMonitor } = require(${JSON.stringify(helper)});
      registerMainProcessFailureMonitor(process, createMainProcessFailureReporter(console.error.bind(console)));
      Promise.reject(new Error("bounded rejection"));
    `;
    // Node, not bun: the desktop main process runs on Electron's Node runtime.
    const node = Bun.which("node");
    expect(node).not.toBeNull();
    const child = Bun.spawn([node!, "-e", script], { stdout: "pipe", stderr: "pipe" });
    const [exitCode, stderr] = await beforeDeadline(
      Promise.all([child.exited, new Response(child.stderr).text()]),
      () => child.kill(),
    );
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("[desktop] UNCAUGHT_EXCEPTION unhandledRejection");
    expect(stderr).toContain("bounded rejection");
  });

  test("logs a startup failure before showing the dialog and quitting", () => {
    const actions: string[] = [];
    const error = new Error("startup failed");
    const failures = createMainProcessFailureReporter(
      (prefix, received) => {
        expect(prefix).toBe("[desktop] STARTUP_FAILED");
        expect(received).toBe(error);
        actions.push("log");
      },
    );
    handleStartupFailure(error, failures, () => actions.push("dialog"), () => actions.push("quit"));
    expect(actions).toEqual(["log", "dialog", "quit"]);
  });
});
