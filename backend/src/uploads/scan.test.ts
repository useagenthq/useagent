import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  UploadScanError,
  UploadScannerUnavailableError,
  scanUploadBytes,
  setUploadScannerForTest,
} from "./scan";

const originalNodeEnv = process.env.NODE_ENV;

function withDeadline<T>(promise: Promise<T>, timeoutMs = 2_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("test deadline exceeded")), timeoutMs);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

afterEach(() => {
  setUploadScannerForTest(null);
  delete process.env.UPLOAD_SCAN_COMMAND;
  delete process.env.UPLOAD_SCAN_REQUIRED;
  delete process.env.UPLOAD_SCAN_TIMEOUT_MS;
  if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = originalNodeEnv;
});

describe("upload malware scanner boundary", () => {
  test("allows an explicitly optional scanner in development", async () => {
    process.env.UPLOAD_SCAN_REQUIRED = "false";
    await expect(
      withDeadline(
        scanUploadBytes({
          name: "notes.txt",
          contentType: "text/plain",
          bytes: new TextEncoder().encode("hello"),
        }),
      ),
    ).resolves.toEqual({ scanned: false });
  });

  test("fails closed in production when no scanner is configured", async () => {
    const previousNodeEnv = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = "production";
      delete process.env.UPLOAD_SCAN_REQUIRED;
      delete process.env.UPLOAD_SCAN_COMMAND;

      const failure = withDeadline(
        scanUploadBytes({
          name: "notes.txt",
          contentType: "text/plain",
          bytes: new TextEncoder().encode("hello"),
        }),
      );
      await expect(failure).rejects.toBeInstanceOf(UploadScannerUnavailableError);
      await expect(failure).rejects.toEqual(
        expect.objectContaining({ reason: "not_configured" }),
      );
      await expect(failure).rejects.toThrow("UPLOAD_SCAN_COMMAND");
    } finally {
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
    }
  });

  test("uses a configurable scanner hook without adding an external dependency", async () => {
    const calls: string[] = [];
    setUploadScannerForTest(async (input) => {
      calls.push(`${input.name}:${input.contentType}:${input.bytes.byteLength}`);
      return { scanned: true };
    });

    await expect(
      withDeadline(
        scanUploadBytes({
          name: "report.csv",
          contentType: "text/csv",
          bytes: new TextEncoder().encode("a,b\n"),
        }),
      ),
    ).resolves.toEqual({ scanned: true });
    expect(calls).toEqual(["report.csv:text/csv:4"]);
  });

  test("fails closed when the configured scanner rejects the file", async () => {
    process.env.UPLOAD_SCAN_COMMAND = "false #";

    const failure = withDeadline(
      scanUploadBytes({
        name: "payload.bin",
        contentType: "application/octet-stream",
        bytes: new Uint8Array([1, 2, 3]),
      }),
    );
    await expect(failure).rejects.toBeInstanceOf(UploadScanError);
    await expect(failure).rejects.not.toBeInstanceOf(UploadScannerUnavailableError);
  });

  test("omits scanner stderr when the command cannot start", async () => {
    process.env.UPLOAD_SCAN_COMMAND =
      'echo "plain-secret-7f3a9c" >&2; exit 127 #';

    const failure = withDeadline(
      scanUploadBytes({
        name: "payload.bin",
        contentType: "application/octet-stream",
        bytes: new Uint8Array([1, 2, 3]),
      }),
    );
    await expect(failure).rejects.toBeInstanceOf(UploadScannerUnavailableError);
    await expect(failure).rejects.toEqual(
      expect.objectContaining({ reason: "not_started" }),
    );
    await expect(failure).rejects.toEqual(
      expect.objectContaining({
        message: "upload scanner could not be started (exit 127)",
      }),
    );
  });

  test("reports a scanner stopped by a signal as scanner unavailability", async () => {
    process.env.UPLOAD_SCAN_COMMAND = "kill -KILL $$ #";

    await expect(
      withDeadline(
        scanUploadBytes({
          name: "payload.bin",
          contentType: "application/octet-stream",
          bytes: new Uint8Array([1, 2, 3]),
        }),
      ),
    ).rejects.toEqual(
      expect.objectContaining({
        name: "UploadScannerUnavailableError",
        message: "upload scanner was stopped by signal SIGKILL",
        reason: "stopped",
      }),
    );
  });

  test("reports a non-executable scanner command as scanner unavailability", async () => {
    const directory = await mkdtemp(join(tmpdir(), "useagent-non-executable-scanner-"));
    const scannerPath = join(directory, "scanner");
    try {
      await writeFile(scannerPath, "#!/bin/sh\nexit 0\n", { mode: 0o644 });
      process.env.UPLOAD_SCAN_COMMAND = scannerPath;

      const failure = withDeadline(
        scanUploadBytes({
          name: "payload.bin",
          contentType: "application/octet-stream",
          bytes: new Uint8Array([1, 2, 3]),
        }),
      );
      await expect(failure).rejects.toBeInstanceOf(UploadScannerUnavailableError);
      await expect(failure).rejects.toEqual(
        expect.objectContaining({ reason: "not_started" }),
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("terminates a scanner that exceeds its bounded execution window", async () => {
    process.env.UPLOAD_SCAN_COMMAND = "sleep 5 #";
    process.env.UPLOAD_SCAN_TIMEOUT_MS = "50";

    await expect(
      withDeadline(
        scanUploadBytes({
          name: "payload.bin",
          contentType: "application/octet-stream",
          bytes: new Uint8Array([1, 2, 3]),
        }),
      ),
    ).rejects.toEqual(
      expect.objectContaining({
        name: "UploadScannerUnavailableError",
        message: "upload scanner timed out",
        reason: "timed_out",
      }),
    );
  });

  test("reports an invalid scanner timeout as scanner unavailability", async () => {
    process.env.UPLOAD_SCAN_COMMAND = "true #";
    process.env.UPLOAD_SCAN_TIMEOUT_MS = "not-a-timeout";

    await expect(
      withDeadline(
        scanUploadBytes({
          name: "payload.bin",
          contentType: "application/octet-stream",
          bytes: new Uint8Array([1, 2, 3]),
        }),
      ),
    ).rejects.toEqual(
      expect.objectContaining({
        name: "UploadScannerUnavailableError",
        message: "UPLOAD_SCAN_TIMEOUT_MS must be an integer from 1 to 300000",
        reason: "invalid_timeout",
      }),
    );
  });

  test("treats an empty scanner timeout as the default", async () => {
    process.env.UPLOAD_SCAN_COMMAND = "true #";
    process.env.UPLOAD_SCAN_TIMEOUT_MS = "";

    await expect(
      withDeadline(
        scanUploadBytes({
          name: "payload.bin",
          contentType: "application/octet-stream",
          bytes: new Uint8Array([1, 2, 3]),
        }),
      ),
    ).resolves.toEqual({ scanned: true });
  });
});
