import { appendFileSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { inspect } from "node:util";

export type LogLevel = "log" | "info" | "warn" | "error";

export type LogFileSystem = {
  appendFileSync: typeof appendFileSync;
  mkdirSync: typeof mkdirSync;
  renameSync: typeof renameSync;
  rmSync: typeof rmSync;
  statSync: typeof statSync;
};

export type LogFileWriter = {
  prepare(): boolean;
  write(level: LogLevel, values: readonly unknown[]): boolean;
};

export type MainProcessFailureReporter = {
  startup(error: unknown): void;
  update(error: unknown): void;
  uncaughtException(error: unknown, origin: string): void;
};

export type ProcessFailureMonitor = {
  on(event: "uncaughtExceptionMonitor", listener: (error: unknown, origin: string) => void): unknown;
};

const REDACTED = "[REDACTED]";
const TRUNCATED = " [truncated]\n";
export const DEFAULT_MAX_LOG_BYTES = 5 * 1024 * 1024;
export const DEFAULT_MAX_ENTRY_BYTES = 64 * 1024;

const nodeFileSystem: LogFileSystem = { appendFileSync, mkdirSync, renameSync, rmSync, statSync };

export function afterSingleInstanceLock<T>(hasLock: boolean, start: () => T): T | undefined {
  return hasLock ? start() : undefined;
}

export function redactLogText(value: string): string {
  return value
    .replace(/(\b(?:authorization|cookie)\b["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\r\n}]*)/gi, `$1${REDACTED}`)
    .replace(/((?:__Secure-|__Host-)?better-auth\.(?:session_token|session_data)\s*=\s*)(?:"[^"]*"|'[^']*'|[^;\s,'"}]+)/gi, `$1${REDACTED}`)
    .replace(/([?&#](?:[A-Za-z0-9_-]*(?:token|secret|password)|[A-Za-z0-9_-]*api[_-]?key|code)=)([^&#\s'"`,;}]*)/gi, `$1${REDACTED}`)
    .replace(/(\b(?:[A-Za-z0-9_-]*(?:token|secret|password)|[A-Za-z0-9_-]*api[_-]?key)\b["']?\s*[:=]\s*)(?:'[^'\r\n]*'|"[^"\r\n]*"|[^&#,;\s}\r\n]+)/gi, `$1${REDACTED}`)
    .replace(/\bBearer\s+[^\s,'";}]+/gi, `Bearer ${REDACTED}`)
    .replace(/\buart_[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, REDACTED)
    .replace(/\b[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, REDACTED);
}

function inspectValue(value: unknown): string {
  try {
    return inspect(value, { breakLength: Infinity, compact: true, depth: 6 });
  } catch {
    return "[Unserializable]";
  }
}

function boundedLine(value: string, maxBytes: number): string {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= Buffer.byteLength(TRUNCATED)) {
    throw new Error("The log entry byte limit is too small.");
  }
  if (Buffer.byteLength(value) <= maxBytes) return value;
  const source = Buffer.from(value.endsWith("\n") ? value.slice(0, -1) : value);
  let prefix = source.subarray(0, maxBytes - Buffer.byteLength(TRUNCATED)).toString("utf8");
  while (Buffer.byteLength(prefix + TRUNCATED) > maxBytes) prefix = prefix.slice(0, -1);
  return prefix + TRUNCATED;
}

export function formatLogEntry(
  level: LogLevel,
  values: readonly unknown[],
  now = new Date(),
  maxBytes = DEFAULT_MAX_ENTRY_BYTES,
): string {
  const message = redactLogText(values.map(inspectValue).join(" ")).replace(/\r/g, "\\r").replace(/\n/g, "\\n");
  return boundedLine(`${now.toISOString()} ${level.toUpperCase()} ${message}\n`, maxBytes);
}

export function shouldRotateLog(currentBytes: number, nextEntryBytes: number, maxBytes = DEFAULT_MAX_LOG_BYTES): boolean {
  return currentBytes > 0 && currentBytes + nextEntryBytes > maxBytes;
}

export function createLogFileWriter(
  file: string,
  fileSystem: LogFileSystem = nodeFileSystem,
  options: { maxBytes?: number; maxEntryBytes?: number; now?: () => Date } = {},
): LogFileWriter {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_LOG_BYTES;
  const maxEntryBytes = Math.min(options.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES, maxBytes);
  const oldFile = `${file}.old`;
  let currentBytes = 0;
  let prepared: boolean | undefined;
  let rotationEnabled = true;
  const prepare = (): boolean => {
    if (prepared !== undefined) return prepared;
    try {
      fileSystem.mkdirSync(dirname(file), { recursive: true });
      try {
        currentBytes = fileSystem.statSync(file).size;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      prepared = true;
    } catch {
      prepared = false;
    }
    return prepared;
  };
  return {
    prepare,
    write(level, values): boolean {
      try {
        if (!prepare()) return false;
        const entry = formatLogEntry(level, values, options.now?.() ?? new Date(), maxEntryBytes);
        const entryBytes = Buffer.byteLength(entry);
        if (rotationEnabled && shouldRotateLog(currentBytes, entryBytes, maxBytes)) {
          try {
            fileSystem.rmSync(oldFile, { force: true });
            fileSystem.renameSync(file, oldFile);
            currentBytes = 0;
          } catch {
            rotationEnabled = false;
          }
        }
        fileSystem.appendFileSync(file, entry, { encoding: "utf8", mode: 0o600 });
        currentBytes += entryBytes;
        return true;
      } catch {
        return false;
      }
    },
  };
}

export function createMainProcessFailureReporter(
  logError: (...values: unknown[]) => void,
): MainProcessFailureReporter {
  return {
    startup(error): void {
      logError("[desktop] STARTUP_FAILED", error);
    },
    update(error): void {
      logError("[desktop:update] UPDATE_FAILED", error);
    },
    uncaughtException(error, origin): void {
      logError("[desktop] UNCAUGHT_EXCEPTION", origin, error);
    },
  };
}

export function registerMainProcessFailureMonitor(
  processLike: ProcessFailureMonitor,
  failures: MainProcessFailureReporter,
): void {
  processLike.on("uncaughtExceptionMonitor", failures.uncaughtException);
}

export function handleStartupFailure(
  error: unknown,
  failures: MainProcessFailureReporter,
  showDialog: () => void,
  quit: () => void,
): void {
  failures.startup(error);
  showDialog();
  quit();
}

type ConsoleMethods = Pick<Console, LogLevel>;

export function mirrorConsoleToFile(writer: LogFileWriter, target: ConsoleMethods = console): () => void {
  const original = {
    log: target.log,
    info: target.info,
    warn: target.warn,
    error: target.error,
  };
  for (const level of ["log", "info", "warn", "error"] as const) {
    target[level] = (...values: unknown[]): void => {
      original[level].apply(target, values);
      writer.write(level, values);
    };
  }
  return () => {
    for (const level of ["log", "info", "warn", "error"] as const) target[level] = original[level];
  };
}
