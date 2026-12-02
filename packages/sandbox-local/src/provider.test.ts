import { describe, expect, test } from "bun:test";
import { type LocalSandboxInfo, RpcError } from "@useagent/runner-protocol";
import {
  SandboxNotFoundError,
  SandboxUnresponsiveError,
  memorySandboxLabelStore,
} from "@useagent/sandbox-contract";
import { sandboxProviderConformance } from "@useagent/sandbox-contract/conformance";
import { type FakeLink, fakeLink, fakeLinkDirectory } from "./fake-link";
import { localProviderConfig } from "./plugin";
import {
  LocalProvider,
  RunnerOfflineError,
  RunnerPreparingError,
  SandboxImageUnavailableError,
} from "./provider";

const IMAGE = { ref: "ghcr.io/useagenthq/sandbox:test", digest: "sha256:" + "a".repeat(64) };
const ENV = { SANDBOX_IMAGE_REF: IMAGE.ref, SANDBOX_IMAGE_DIGEST: IMAGE.digest, SANDBOX_CPU: "2", SANDBOX_MEMORY_GIB: "4" };

function info(overrides: Partial<LocalSandboxInfo> = {}): LocalSandboxInfo {
  return { id: "c1", state: "running", labels: { "useagent.runner": "rn1" }, cpu: 2, memoryMb: 4096, imageDigest: IMAGE.digest, createdAt: "2026-09-08T00:00:00Z", ...overrides };
}

function runner(overrides: Partial<Parameters<typeof fakeLink>[0]> = {}): FakeLink {
  return fakeLink({
    id: "rn1",
    onCall: async (method, params) => {
      switch (method) {
        case "sandbox.create":
          return info({ labels: { ...(params as { labels: Record<string, string> }).labels, "useagent.runner": "rn1" } });
        case "sandbox.get":
          if ((params as { sandboxId: string }).sandboxId !== "c1") throw Object.assign(new Error("no"), { code: "not_found" });
          return info();
        case "sandbox.list":
          return [info(), info({ id: "c2", state: "stopped" })];
        case "sandbox.start":
          return info();
        case "sandbox.delete":
          return null;
        case "process.execute":
          return { exitCode: 0, result: `ran ${(params as { command: string }).command}` };
        case "session.execute":
          return { cmdId: "cmd-1", output: "out", exitCode: 0 };
        case "session.get":
          return { commands: [{ id: "cmd-1", exitCode: 3 }, { id: "cmd-2" }] };
        case "session.command":
          return { id: "cmd-1", exitCode: 3 };
        case "session.logs":
          return { output: "log body" };
        case "session.list":
          return { sessions: ["a", "b"] };
        case "fs.details":
          return { size: 42 };
        case "pty.resize":
          return null;
        default:
          return null;
      }
    },
    ...overrides,
  });
}

async function drain(provider: LocalProvider): Promise<void> {
  for await (const _ of provider.list()) {
    /* drain */
  }
}

async function within<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

describe("local provider", () => {
  sandboxProviderConformance("Local", () => {
    const link = runner({
      onCall: async (method, params) => {
        switch (method) {
          case "sandbox.create": {
            const request = params as { image?: unknown; labels: Record<string, string> };
            if (!request.image) throw new Error("sandbox.create requires an image");
            return info({ id: "created-by-conformance", labels: { ...request.labels, "useagent.runner": "rn1" } });
          }
          case "sandbox.get":
            if ((params as { sandboxId: string }).sandboxId !== "existing-for-get") {
              throw Object.assign(new Error("no"), { code: "not_found" });
            }
            return info({ id: "existing-for-get", state: "stopped" });
          case "sandbox.list":
            if (params && typeof params === "object" && "sandboxId" in params) throw new Error("sandbox.list does not accept a sandbox id");
            return [
              info({ id: "listed-running" }),
              info({ id: "listed-stopped", state: "stopped" }),
            ];
          default:
            throw new Error(`unexpected conformance call: ${method}`);
        }
      },
    });
    return {
      provider: new LocalProvider(localProviderConfig(ENV, { runnerId: "rn1" }), { links: fakeLinkDirectory([link]) }),
      createOptions: { labels: { "useagent.run": "conformance" } },
      createdId: "local:rn1:created-by-conformance",
      existingId: "local:rn1:existing-for-get",
      listedIds: ["local:rn1:listed-running", "local:rn1:listed-stopped"],
    };
  });

  test("creates on the selected runner with the deployment image, resources, logins and labels", async () => {
    const link = runner();
    const labels = memorySandboxLabelStore();
    const provider = new LocalProvider(localProviderConfig(ENV, { runnerId: "rn1", logins: ["codex"] }), { links: fakeLinkDirectory([link]), labels });
    const handle = await provider.create({ envVars: { A: "1" }, labels: { "useagent.thread": "t1" }, autoStopInterval: 30 });
    expect(handle.id).toBe("local:rn1:c1");
    expect(handle.providerKind).toBe("local");
    expect(handle.cpu).toBe(2);
    expect(handle.memory).toBe(4);
    expect(handle.state).toBe("started");
    expect(link.calls[0]).toEqual({
      method: "sandbox.create",
      params: { image: IMAGE, env: { A: "1" }, labels: { "useagent.thread": "t1" }, cpu: 2, memoryMb: 4096, logins: ["codex"], autoStopMinutes: 30 },
      timeoutMs: 600_000,
    });
    expect((await labels.read(["local:rn1:c1"])).get("local:rn1:c1")).toEqual({ "useagent.thread": "t1" });
    expect(provider.connectionFingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  test("creates under the name the machine pulled, when the plane served the image", async () => {
    const served = { ref: "app.example/useagenthq/sandbox:native-1", digest: IMAGE.digest };
    const link = runner({ image: served });
    const provider = new LocalProvider(localProviderConfig(ENV, { runnerId: "rn1" }), { links: fakeLinkDirectory([link]) });
    await provider.create();
    expect((link.calls[0]?.params as { image: unknown }).image).toEqual(served);
    // A digest the deployment no longer names is not trusted: the deployment's own image goes, and the machine refuses it.
    const stale = runner({ image: { ref: served.ref, digest: "sha256:" + "0".repeat(64) } });
    await new LocalProvider(localProviderConfig(ENV, { runnerId: "rn1" }), { links: fakeLinkDirectory([stale]) }).create();
    expect((stale.calls[0]?.params as { image: unknown }).image).toEqual(IMAGE);
  });

  test("refuses to create without a runner, an image, or a connected runner", async () => {
    const directory = fakeLinkDirectory([runner({ online: false })]);
    await expect(new LocalProvider(localProviderConfig(ENV), { links: directory }).create()).rejects.toThrow(/no runner/);
    await expect(new LocalProvider(localProviderConfig({}, { runnerId: "rn1" }), { links: directory }).create()).rejects.toThrow(/SANDBOX_IMAGE_REF/);
    await expect(new LocalProvider(localProviderConfig(ENV, { runnerId: "rn1" }), { links: directory }).create()).rejects.toBeInstanceOf(RunnerOfflineError);
    await expect(new LocalProvider(localProviderConfig(ENV, { runnerId: "rn1" }), {}).create()).rejects.toThrow(/link directory/);
  });

  test("get and create report an offline runner without exposing its id", async () => {
    const provider = new LocalProvider(localProviderConfig(ENV, { runnerId: "rn1" }), {
      links: fakeLinkDirectory([runner({ online: false })]),
    });
    for (const operation of [() => provider.get("local:rn1:c1"), () => provider.create()]) {
      const error = await operation().catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(RunnerOfflineError);
      expect((error as RunnerOfflineError).message).toBe("Your machine is not connected. Open the desktop app to connect it.");
      expect((error as RunnerOfflineError).message).not.toContain("rn1");
      expect((error as RunnerOfflineError).runnerId).toBe("rn1");
    }
  });

  test("get and create report a connected runner that is preparing its image", async () => {
    const provider = new LocalProvider(localProviderConfig(ENV, { runnerId: "rn1" }), {
      links: fakeLinkDirectory([runner({ online: false, preparing: true })]),
    });
    for (const operation of [() => provider.get("local:rn1:c1"), () => provider.create()]) {
      const error = await operation().catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(RunnerPreparingError);
      expect((error as RunnerPreparingError).message).toBe("Your machine is connected and still getting its sandbox image ready. Try again in a few minutes.");
      expect((error as RunnerPreparingError).message).not.toContain("rn1");
      expect((error as RunnerPreparingError).runnerId).toBe("rn1");
    }
  });

  test("get resolves the runner from the id and merges the plane's labels", async () => {
    const link = runner();
    const labels = memorySandboxLabelStore();
    await labels.write("local:rn1:c1", { "useagent.run": "r9" });
    const provider = new LocalProvider(localProviderConfig(ENV), { links: fakeLinkDirectory([link]), labels });
    const handle = await provider.get("local:rn1:c1");
    expect(handle.labels).toEqual({ "useagent.runner": "rn1", "useagent.run": "r9" });
    await expect(provider.get("local:rn1:nope")).rejects.toBeInstanceOf(SandboxNotFoundError);
    await expect(provider.get("sb-other-provider")).rejects.toBeInstanceOf(SandboxNotFoundError);
    await expect(provider.get("local:rn2:c1")).rejects.toBeInstanceOf(RunnerOfflineError);
  });

  test("get reports a runner missing from the directory without exposing its id", async () => {
    const provider = new LocalProvider(localProviderConfig(ENV), { links: fakeLinkDirectory([runner()]) });
    const error = await provider.get("local:rn2:c1").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RunnerOfflineError);
    expect((error as RunnerOfflineError).message).toBe("Your machine is not connected. Open the desktop app to connect it.");
    expect((error as RunnerOfflineError).message).not.toContain("rn2");
    expect((error as RunnerOfflineError).runnerId).toBe("rn2");
  });

  test("list is complete or it fails", async () => {
    const away = runner({ id: "rn2", online: false });
    const directory = fakeLinkDirectory([runner(), away]);
    const bound = new LocalProvider(localProviderConfig(ENV, { runnerId: "rn2" }), { links: directory });
    await expect(drain(bound)).rejects.toBeInstanceOf(RunnerOfflineError);
    const unbound = new LocalProvider(localProviderConfig(ENV), { links: directory });
    await expect(drain(unbound)).rejects.toBeInstanceOf(RunnerOfflineError);
  });

  test("a bound provider lists its machine", async () => {
    const bound = new LocalProvider(localProviderConfig(ENV, { runnerId: "rn1" }), { links: fakeLinkDirectory([runner(), runner({ id: "rn2", online: false })]) });
    const ids: string[] = [];
    for await (const handle of bound.list()) ids.push(`${handle.id}:${handle.state}`);
    expect(ids).toEqual(["local:rn1:c1:started", "local:rn1:c2:stopped"]);
  });

  test("an unbound list reports an offline runner without exposing its id", async () => {
    const unbound = new LocalProvider(localProviderConfig(ENV), { links: fakeLinkDirectory([runner(), runner({ id: "rn2", online: false })]) });
    const error = await drain(unbound).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RunnerOfflineError);
    expect((error as RunnerOfflineError).message).toBe("Your machine is not connected. Open the desktop app to connect it.");
    expect((error as RunnerOfflineError).message).not.toContain("rn2");
    expect((error as RunnerOfflineError).runnerId).toBe("rn2");
  });

  test("an unbound list reports a connected runner that is preparing its image", async () => {
    const unbound = new LocalProvider(localProviderConfig(ENV), { links: fakeLinkDirectory([runner(), runner({ id: "rn2", online: false, preparing: true })]) });
    const error = await drain(unbound).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RunnerPreparingError);
    expect((error as RunnerPreparingError).message).toBe("Your machine is connected and still getting its sandbox image ready. Try again in a few minutes.");
    expect((error as RunnerPreparingError).message).not.toContain("rn2");
    expect((error as RunnerPreparingError).runnerId).toBe("rn2");
  });

  test("calls carry deadlines that outlast the command they ask for", async () => {
    const link = runner();
    const provider = new LocalProvider(localProviderConfig(ENV, { runnerId: "rn1" }), { links: fakeLinkDirectory([link]) });
    const handle = await provider.create();
    await handle.process.executeCommand("sleep 200", undefined, undefined, 300);
    await handle.process.executeSessionCommand("s", { command: "x" }, 45);
    await handle.process.executeSessionCommand("s", { command: "x", runAsync: true }, 45);
    await handle.start();
    await handle.delete();
    const byMethod = Object.fromEntries(link.calls.map((c) => [c.method + (c.params && (c.params as { runAsync?: boolean }).runAsync ? ":async" : ""), c.timeoutMs]));
    expect(byMethod["sandbox.create"]).toBe(600_000);
    expect(byMethod["process.execute"]).toBe(305_000);
    expect(byMethod["session.execute"]).toBe(50_000);
    expect(byMethod["session.execute:async"]).toBeUndefined();
    expect(byMethod["sandbox.start"]).toBe(180_000);
    expect(byMethod["sandbox.delete"]).toBe(120_000);
  });

  test("start, delete and preview links go through the link", async () => {
    const link = runner();
    const labels = memorySandboxLabelStore();
    const provider = new LocalProvider(localProviderConfig(ENV), { links: fakeLinkDirectory([link]), labels });
    const handle = await provider.get("local:rn1:c1");
    await handle.start();
    const preview = await handle.getPreviewLink(37_733);
    expect(preview).toEqual({ url: "http://127.0.0.1:40001", token: "", headers: {} });
    expect(link.forwards).toEqual([{ sandboxId: "c1", port: 37_733 }]);
    await labels.write(handle.id, { x: "y" });
    await handle.delete();
    expect(handle.state).toBe("deleted");
    expect(link.released).toEqual(["c1"]);
    expect((await labels.read([handle.id])).size).toBe(0);
    expect(link.calls.map((c) => c.method)).toEqual(["sandbox.get", "sandbox.start", "sandbox.delete"]);
  });
});

describe("local process and file system", () => {
  test("maps an RPC timeout to the neutral unresponsive error", async () => {
    const cause = new RpcError("timeout", "process.execute did not answer within 605000 ms");
    const link = runner({
      onCall: async (method, params) => {
        if (method === "process.execute") throw cause;
        return runner().call(method, params);
      },
    });
    const provider = new LocalProvider(localProviderConfig(ENV), { links: fakeLinkDirectory([link]) });
    const { process } = await provider.get("local:rn1:c1");

    const error = await process.executeCommand("sleep 600", undefined, undefined, 600)
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(SandboxUnresponsiveError);
    expect((error as SandboxUnresponsiveError).operation).toBe("process.execute");
    expect((error as Error).cause).toBe(cause);
  });

  test("maps a closed RpcError from another package copy", async () => {
    const cause = Object.assign(new Error("link closed"), { name: "RpcError", code: "closed" });
    const link = runner({
      onCall: async (method, params) => {
        if (method === "session.logs") throw cause;
        return runner().call(method, params);
      },
    });
    const provider = new LocalProvider(localProviderConfig(ENV), { links: fakeLinkDirectory([link]) });
    const { process } = await provider.get("local:rn1:c1");

    const error = await process.getSessionCommandLogs("s", "cmd-1")
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(SandboxUnresponsiveError);
    expect((error as SandboxUnresponsiveError).operation).toBe("session.logs");
    expect((error as Error).cause).toBe(cause);
  });

  test("passes a lifecycle RPC timeout through unchanged", async () => {
    const cause = Object.assign(new Error("sandbox.start did not answer"), { name: "RpcError", code: "timeout" });
    const link = runner({
      onCall: async (method, params) => {
        if (method === "sandbox.start") throw cause;
        return runner().call(method, params);
      },
    });
    const provider = new LocalProvider(localProviderConfig(ENV), { links: fakeLinkDirectory([link]) });
    const handle = await provider.get("local:rn1:c1");

    await expect(handle.start()).rejects.toBe(cause);
  });

  test("passes another RpcError through unchanged", async () => {
    const cause = new RpcError("refused", "command was refused");
    const link = runner({
      onCall: async (method, params) => {
        if (method === "process.execute") throw cause;
        return runner().call(method, params);
      },
    });
    const provider = new LocalProvider(localProviderConfig(ENV), { links: fakeLinkDirectory([link]) });
    const { process } = await provider.get("local:rn1:c1");

    await expect(process.executeCommand("false")).rejects.toBe(cause);
  });

  test("maps every SandboxProcess call to its rpc", async () => {
    const link = runner();
    const provider = new LocalProvider(localProviderConfig(ENV), { links: fakeLinkDirectory([link]) });
    const { process } = await provider.get("local:rn1:c1");
    expect(await process.executeCommand("id", "/x", { A: "1" }, 5)).toEqual({ result: "ran id", exitCode: 0 });
    await process.createSession("s");
    expect(await process.executeSessionCommand("s", { command: "echo", runAsync: true }, 9)).toEqual({ cmdId: "cmd-1", output: "out", stdout: "out", stderr: "", exitCode: 0 });
    expect(await process.getSession("s")).toEqual({ sessionId: "s", commands: [{ id: "cmd-1", exitCode: 3 }, { id: "cmd-2" }] });
    expect(await process.getSessionCommand?.("s", "cmd-1")).toEqual({ id: "cmd-1", exitCode: 3 });
    expect(await process.getSessionCommandLogs("s", "cmd-1")).toEqual({ output: "log body", stdout: "log body", stderr: "" });
    await process.sendSessionCommandInput?.("s", "cmd-1", "hi\n");
    expect(await process.listSessions?.()).toEqual([{ sessionId: "a", commands: [] }, { sessionId: "b", commands: [] }]);
    await process.deleteSession("s");
    const methods = link.calls.map((c) => c.method);
    expect(methods).toEqual(["sandbox.get", "process.execute", "session.create", "session.execute", "session.get", "session.command", "session.logs", "session.input", "session.list", "session.delete"]);
    expect(link.calls[1]?.params).toEqual({ sandboxId: "c1", command: "id", cwd: "/x", env: { A: "1" }, timeoutSeconds: 5 });
    expect(link.calls[7]?.params).toEqual({ sandboxId: "c1", sessionId: "s", commandId: "cmd-1", data: "hi\n" });
  });

  test("files travel as streams and log following reads until the runner ends the stream", async () => {
    const encoder = new TextEncoder();
    const written: { target: unknown; bytes: Uint8Array[] }[] = [];
    const link = runner({
      onStream: async (target, far) => {
        const t = target as { kind: string };
        if (t.kind === "file.read") {
          await far.write(encoder.encode("file "));
          await far.write(encoder.encode("body"));
          far.end();
        } else if (t.kind === "file.write") {
          const entry = { target, bytes: [] as Uint8Array[] };
          written.push(entry);
          void (async () => {
            for await (const chunk of far.readable) entry.bytes.push(chunk);
            far.end();
          })();
        } else if (t.kind === "logs.follow") {
          await far.write(encoder.encode("line 1\n"));
          await far.write(encoder.encode("line 2\n"));
          far.end();
        }
      },
    });
    const provider = new LocalProvider(localProviderConfig(ENV), { links: fakeLinkDirectory([link]) });
    const { fs, process } = await provider.get("local:rn1:c1");
    expect((await fs.downloadFile("/home/user/a.txt")).toString("utf8")).toBe("file body");
    await fs.uploadFile(Buffer.from("upload me"), "/home/user/b.txt");
    expect(written[0]?.target).toEqual({ kind: "file.write", sandboxId: "c1", path: "/home/user/b.txt" });
    expect(Buffer.concat(written[0]!.bytes).toString("utf8")).toBe("upload me");
    expect(await fs.getFileDetails("/home/user/b.txt")).toEqual({ size: 42 });
    const lines: string[] = [];
    await process.followSessionCommandLogs?.("s", "cmd-1", (chunk) => lines.push(chunk), () => {});
    expect(lines.join("")).toBe("line 1\nline 2\n");
  });

  test("a download or a log follow whose stream fails after its last byte fails the caller", async () => {
    const encoder = new TextEncoder();
    const link = runner({
      onStream: async (_target, far) => {
        await far.write(encoder.encode("partial"));
        far.end();
        far.reset("disk read failed");
      },
    });
    const provider = new LocalProvider(localProviderConfig(ENV), { links: fakeLinkDirectory([link]) });
    const { fs, process } = await provider.get("local:rn1:c1");
    await expect(fs.downloadFile("/home/user/a.txt")).rejects.toThrow(/disk read failed/);
    await expect(process.followSessionCommandLogs?.("s", "cmd-1", () => {}, () => {})).rejects.toThrow(/disk read failed/);
  });

  test("an upload the runner rejects fails the caller", async () => {
    const link = runner({
      onStream: async (_target, far) => {
        void (async () => {
          for await (const _chunk of far.readable) {
            /* drain */
          }
          far.reset("disk full");
        })();
      },
    });
    const provider = new LocalProvider(localProviderConfig(ENV), { links: fakeLinkDirectory([link]) });
    const { fs } = await provider.get("local:rn1:c1");
    await expect(fs.uploadFile(Buffer.from("x"), "/home/user/c.txt")).rejects.toThrow(/disk full/);
  });

  test("maps closed and timed-out file stream opens from another package copy", async () => {
    for (const { code, operation, invoke } of [
      {
        code: "closed",
        operation: "file.download",
        invoke: (fs: Awaited<ReturnType<LocalProvider["get"]>>["fs"]) => fs.downloadFile("/home/user/a.txt"),
      },
      {
        code: "timeout",
        operation: "file.upload",
        invoke: (fs: Awaited<ReturnType<LocalProvider["get"]>>["fs"]) => fs.uploadFile(Buffer.from("x"), "/home/user/a.txt"),
      },
    ] as const) {
      const cause = Object.assign(new Error(`stream ${code}`), { name: "StreamRefusedError", code });
      const link = runner({ onStream: async () => { throw cause; } });
      const provider = new LocalProvider(localProviderConfig(ENV), { links: fakeLinkDirectory([link]) });
      const { fs } = await provider.get("local:rn1:c1");

      const error = await invoke(fs).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(SandboxUnresponsiveError);
      expect((error as SandboxUnresponsiveError).operation).toBe(operation);
      expect((error as Error).message).toBe(`The sandbox stopped responding (${operation})`);
      expect((error as Error).cause).toBe(cause);
    }
  });

  test("passes another file stream refusal through unchanged", async () => {
    const cause = Object.assign(new Error("file is missing"), { name: "StreamRefusedError", code: "not_found" });
    const link = runner({ onStream: async () => { throw cause; } });
    const provider = new LocalProvider(localProviderConfig(ENV), { links: fakeLinkDirectory([link]) });
    const { fs } = await provider.get("local:rn1:c1");

    await expect(fs.downloadFile("/home/user/missing.txt")).rejects.toBe(cause);
  });

  test("maps a link close after a file stream opens", async () => {
    for (const { operation, invoke } of [
      {
        operation: "file.download",
        invoke: (fs: Awaited<ReturnType<LocalProvider["get"]>>["fs"]) =>
          fs.downloadFile("/home/user/a.txt"),
      },
      {
        operation: "file.upload",
        invoke: (fs: Awaited<ReturnType<LocalProvider["get"]>>["fs"]) =>
          fs.uploadFile(Buffer.from("x"), "/home/user/a.txt"),
      },
    ] as const) {
      let link!: FakeLink;
      link = runner({
        onStream: async (target, far) => {
          if ((target as { kind: string }).kind === "file.read") {
            await far.write(new TextEncoder().encode("partial"));
          }
          setTimeout(() => {
            link.online = false;
            far.reset("link closed during file transfer");
          }, 0);
        },
      });
      const provider = new LocalProvider(localProviderConfig(ENV), {
        links: fakeLinkDirectory([link]),
      });
      const { fs } = await provider.get("local:rn1:c1");

      const error = await invoke(fs).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(SandboxUnresponsiveError);
      expect((error as SandboxUnresponsiveError).operation).toBe(operation);
      expect((error as Error).cause).toBeInstanceOf(Error);
      expect(((error as Error).cause as Error).message).toBe(
        "stream reset by peer: link closed during file transfer",
      );
    }
  });

  test("an upload times out and resets a runner that never half-closes", async () => {
    const reset = Promise.withResolvers<Error>();
    const link = runner({
      onStream: async (_target, far) => {
        void far.done.catch((error: unknown) => reset.resolve(error as Error));
      },
    });
    const provider = new LocalProvider(localProviderConfig(ENV), { links: fakeLinkDirectory([link]) });
    const { fs } = await provider.get("local:rn1:c1");
    const testDeadlineMs = 1_000;
    await expect(
      within(
        fs.uploadFile(Buffer.from("x"), "/home/user/slow.txt", 0.05),
        testDeadlineMs,
        "upload did not settle within the test deadline",
      ),
    ).rejects.toThrow("upload to /home/user/slow.txt timed out after 0.05 seconds");
    await expect(
      within(reset.promise, testDeadlineMs, "peer reset did not settle within the test deadline"),
    ).resolves.toMatchObject({
      message: "stream reset by peer: upload to /home/user/slow.txt timed out after 0.05 seconds",
    });
  });

  test("an upload that finishes resolves when it has a timeout", async () => {
    const link = runner({
      onStream: async (_target, far) => {
        void (async () => {
          const reader = far.readable.getReader();
          while (!(await reader.read()).done) {}
          far.end();
        })();
      },
    });
    const provider = new LocalProvider(localProviderConfig(ENV), { links: fakeLinkDirectory([link]) });
    const { fs } = await provider.get("local:rn1:c1");
    await expect(fs.uploadFile(Buffer.from("x"), "/home/user/fast.txt", 0.2)).resolves.toBeUndefined();
  });

  test("a pty is a stream with resize over rpc", async () => {
    const encoder = new TextEncoder();
    let far: Parameters<NonNullable<Parameters<typeof fakeLink>[0]["onStream"]>>[1] | null = null;
    const link = runner({
      onStream: async (target, stream) => {
        expect(target).toEqual({ kind: "pty", sandboxId: "c1", cols: 80, rows: 24, cwd: undefined });
        far = stream;
        void (async () => {
          for await (const chunk of stream.readable) await stream.write(encoder.encode(`echo:${new TextDecoder().decode(chunk)}`));
        })();
      },
    });
    const provider = new LocalProvider(localProviderConfig(ENV), { links: fakeLinkDirectory([link]) });
    const { process } = await provider.get("local:rn1:c1");
    const output: string[] = [];
    const pty = await process.createPty({ id: "t", cols: 80, rows: 24, onData: (data) => { output.push(new TextDecoder().decode(data)); } });
    await pty.waitForConnection();
    await pty.sendInput("ls\n");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(output.join("")).toBe("echo:ls\n");
    await pty.resize(120, 40);
    expect(link.calls.at(-1)).toEqual({ method: "pty.resize", params: { streamId: expect.any(Number), cols: 120, rows: 40 } });
    far!.end();
    await pty.disconnect();
    expect(await pty.waitForTermination()).toEqual({});
  });
});

describe("sandbox image on the machine", () => {
  test("a machine that could not make the image present fails the create with what the person should do", async () => {
    const refusing = (code: string, message: string) =>
      runner({
        onCall: async (method) => {
          if (method === "sandbox.create") throw Object.assign(new Error(message), { code });
          return null;
        },
      });
    const provider = (link: FakeLink) => new LocalProvider(localProviderConfig(ENV, { runnerId: "rn1" }), { links: fakeLinkDirectory([link]) });
    const missing = await provider(refusing("image_missing", "the sandbox image is still downloading on this machine (42%) after 5 min")).create().catch((e: unknown) => e);
    expect(missing).toBeInstanceOf(SandboxImageUnavailableError);
    expect((missing as Error).message).toBe("Update the desktop app to get the new sandbox image: the sandbox image is still downloading on this machine (42%) after 5 min");
    const stalled = await provider(refusing("image_pull_stalled", "the sandbox image pull made no progress in 5 min; on a Mac this is usually the one-time keychain prompt waiting for an answer")).create().catch((e: unknown) => e);
    expect((stalled as SandboxImageUnavailableError).code).toBe("image_pull_stalled");
    expect((stalled as Error).message).toBe("Check the desktop app on the machine: the sandbox image pull made no progress in 5 min; on a Mac this is usually the one-time keychain prompt waiting for an answer");
    // Any other refusal keeps the machine's own words.
    const limit = await provider(refusing("refused", "this machine is at its limit of 2 running sandboxes")).create().catch((e: unknown) => e);
    expect(limit).not.toBeInstanceOf(SandboxImageUnavailableError);
    expect((limit as Error).message).toBe("this machine is at its limit of 2 running sandboxes");
  });
});

describe("sandbox image on a machine running an older runner", () => {
  test("the outright digest refusal of a runner without on-demand pulls maps to the same action", async () => {
    const link = runner({
      onCall: async (method) => {
        if (method === "sandbox.create") throw Object.assign(new Error(`image ${IMAGE.ref} is not at digest ${IMAGE.digest} on this machine`), { code: "refused" });
        return null;
      },
    });
    const error = await new LocalProvider(localProviderConfig(ENV, { runnerId: "rn1" }), { links: fakeLinkDirectory([link]) }).create().catch((e: unknown) => e);
    expect((error as SandboxImageUnavailableError).code).toBe("image_missing");
    expect((error as Error).message).toBe(`Update the desktop app to get the new sandbox image: image ${IMAGE.ref} is not at digest ${IMAGE.digest} on this machine`);
  });
});
