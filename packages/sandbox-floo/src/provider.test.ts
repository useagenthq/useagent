import { describe, expect, test } from "bun:test";
import { SandboxNotFoundError, memorySandboxLabelStore } from "@useagent/sandbox-contract";
import { sandboxProviderConformance } from "@useagent/sandbox-contract/conformance";
import {
  type FlooApiConfig,
  type FlooProviderOptions,
  composeFlooCommand,
  flooSandboxProvider,
  flooSandboxState,
} from "./provider";

const config: FlooApiConfig = {
  apiKey: "floo_test_key",
  apiUrl: "https://floo.example.test",
  previewPorts: [3000, 6080],
};

interface FakeSandbox {
  id: string;
  state: string;
  cpu: number;
  memory_gb: number;
  tunnels: Array<{ port: number; url: string; token: string }>;
}

interface FakeCommand {
  id: string;
  status: string;
  stdout: string;
  stderr: string;
  exit_code?: number;
}

function fakeFlooApi(
  initial: FakeSandbox[] = [],
  options: { pageSize?: number } = {},
) {
  const sandboxes = new Map(initial.map((sandbox) => [sandbox.id, { ...sandbox }]));
  const commands = new Map<string, FakeCommand>();
  const files = new Map<string, Buffer>();
  const requests: Array<{ method: string; path: string; body: unknown; headers: Headers }> = [];
  let created = 0;
  let commandCount = 0;

  const json = (status: number, payload: unknown) => status === 204
    ? new Response(null, { status })
    : Response.json(payload, { status });
  const fetchImpl = async (input: string, init: RequestInit): Promise<Response> => {
    const url = new URL(input);
    const path = url.pathname.replace(/^\/v1/, "");
    const method = init.method ?? "GET";
    const body = typeof init.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    const headers = new Headers(init.headers);
    requests.push({ method, path: `${path}${url.search}`, body, headers });
    if (headers.get("authorization") !== "Bearer floo_test_key") {
      return json(401, { code: "invalid_key", message: "words do not classify this failure" });
    }

    if (method === "POST" && path === "/sandboxes") {
      created += 1;
      const id = `floo_${created}`;
      const tunnels = ((body?.tunnels ?? []) as Array<{ port: number }>).map(({ port }) => ({
        port,
        url: `https://${id}-${port}.preview.getfloo.com/`,
        token: `token-${port}`,
      }));
      const sandbox = { id, state: "ready", cpu: 4, memory_gb: 4, tunnels };
      sandboxes.set(id, sandbox);
      return json(201, { sandbox });
    }
    if (method === "GET" && path === "/sandboxes") {
      const all = [...sandboxes.values()];
      const start = Number(url.searchParams.get("cursor") ?? "0");
      const pageSize = options.pageSize ?? Math.max(all.length, 1);
      return json(200, {
        sandboxes: all.slice(start, start + pageSize),
        next_cursor: start + pageSize < all.length ? String(start + pageSize) : null,
      });
    }

    const sandboxMatch = /^\/sandboxes\/([^/]+)(?:\/(.*))?$/.exec(path);
    if (!sandboxMatch) return json(404, { code: "missing_route" });
    const sandboxId = decodeURIComponent(sandboxMatch[1]!);
    const sandbox = sandboxes.get(sandboxId);
    if (!sandbox) return json(404, { code: "whatever", message: "not based on this text" });
    const sub = sandboxMatch[2] ?? "";

    if (method === "GET" && sub === "") return json(200, { sandbox });
    if (method === "POST" && sub === "start") {
      sandbox.state = "ready";
      return json(200, { sandbox });
    }
    if (method === "DELETE" && sub === "") {
      sandboxes.delete(sandboxId);
      return json(204, {});
    }
    if (method === "POST" && sub === "commands") {
      commandCount += 1;
      const id = `cmd_${commandCount}`;
      const command = String(body?.command ?? "");
      const isPty = body?.pty !== undefined;
      const record: FakeCommand = {
        id,
        status: isPty ? "running" : "completed",
        stdout: command.includes("printf") ? "hello\n" : `ran: ${command}`,
        stderr: "",
        ...(isPty ? {} : { exit_code: 0 }),
      };
      commands.set(id, record);
      return json(201, { command: record });
    }

    const commandMatch = /^commands\/([^/]+)(?:\/(.*))?$/.exec(sub);
    if (commandMatch) {
      const command = commands.get(decodeURIComponent(commandMatch[1]!));
      if (!command) return json(404, { code: "command_missing" });
      const action = commandMatch[2] ?? "";
      if (method === "GET" && action === "") return json(200, { command });
      if (method === "GET" && action === "logs") {
        return json(200, { stdout: command.stdout, stderr: command.stderr });
      }
      if (method === "POST" && (action === "input" || action === "resize")) return json(200, {});
      if (method === "DELETE" && action === "") {
        command.status = "killed";
        command.exit_code = 137;
        return json(200, {});
      }
    }

    if (method === "GET" && sub === "files/metadata") {
      const content = files.get(`${sandboxId}:${url.searchParams.get("path") ?? ""}`);
      return content ? json(200, { size: content.length }) : json(404, { code: "file_missing" });
    }
    if (method === "GET" && sub === "files") {
      const content = files.get(`${sandboxId}:${url.searchParams.get("path") ?? ""}`);
      return content
        ? json(200, { content: content.toString("base64"), encoding: "base64" })
        : json(404, { code: "file_missing" });
    }
    if (method === "PUT" && sub === "files") {
      files.set(`${sandboxId}:${String(body?.path)}`, Buffer.from(String(body?.content), "base64"));
      return json(200, {});
    }
    return json(404, { code: "missing_route" });
  };

  return { commands, fetchImpl, files, requests, sandboxes };
}

const noSleep = (): Promise<void> => Promise.resolve();

function provider(
  api: ReturnType<typeof fakeFlooApi>,
  overrides: Partial<FlooApiConfig> = {},
  labels = memorySandboxLabelStore(),
  options: Pick<FlooProviderOptions, "sleep"> = {},
) {
  return {
    labels,
    provider: flooSandboxProvider(
      { ...config, ...overrides },
      { fetchImpl: api.fetchImpl, labels, sleep: options.sleep ?? noSleep },
    ),
  };
}

function existing(id: string, state = "ready"): FakeSandbox {
  return {
    id,
    state,
    cpu: 4,
    memory_gb: 4,
    tunnels: [
      { port: 3000, url: `https://${id}-3000.preview.getfloo.com/`, token: "token-3000" },
      { port: 6080, url: `https://${id}-6080.preview.getfloo.com/`, token: "token-6080" },
    ],
  };
}

describe("Floo sandbox provider", () => {
  test("connection identity pins endpoint, tunnel declaration, and key", () => {
    const identity = flooSandboxProvider(config).connectionFingerprint;
    expect(identity).toMatch(/^[a-f0-9]{64}$/);
    expect(flooSandboxProvider({ ...config }).connectionFingerprint).toBe(identity);
    expect(flooSandboxProvider({ ...config, apiKey: "other" }).connectionFingerprint).not.toBe(identity);
    expect(flooSandboxProvider({ ...config, apiUrl: "https://other.example" }).connectionFingerprint).not.toBe(identity);
    expect(flooSandboxProvider({ ...config, previewPorts: [3000] }).connectionFingerprint).not.toBe(identity);
  });

  sandboxProviderConformance("Floo", () => {
    const api = fakeFlooApi([existing("floo_existing", "stopped")]);
    return {
      provider: provider(api).provider,
      createOptions: { snapshot: "image_123" },
      createdId: "floo_1",
      existingId: "floo_existing",
      listedIds: ["floo_existing", "floo_1"],
    };
  });

  test("create sends the snapshot image, resources, timers, env, and eight-or-fewer tunnels", async () => {
    const api = fakeFlooApi();
    const labels = memorySandboxLabelStore();
    const floo = provider(api, { previewPorts: [3000, 5173] }, labels).provider;
    const sandbox = await floo.create({
      snapshot: "image_123",
      envVars: { RUN_ID: "run_1" },
      labels: { "useagent.run": "run_1" },
      autoStopInterval: 30,
      autoDeleteInterval: 1440,
    });
    expect(api.requests[0]?.method).toBe("POST");
    expect(api.requests[0]?.path).toBe("/sandboxes");
    expect(api.requests[0]?.body).toEqual({
      image_id: "image_123",
      env: { RUN_ID: "run_1" },
      resources: { cpu: 4, memory_mb: 4096 },
      tunnels: [
        { port: 3000, visibility: "private" },
        { port: 5173, visibility: "private" },
      ],
      idle_timeout_seconds: 1800,
      expires_in_seconds: 86400,
    });
    expect(api.requests[0]?.headers.get("authorization")).toBe("Bearer floo_test_key");
    expect(sandbox.providerKind).toBe("floo");
    expect(sandbox.cpu).toBe(4);
    expect(sandbox.memory).toBe(4);
    expect(sandbox.labels).toEqual({ "useagent.run": "run_1" });
    expect((await labels.read(["floo_1"])).get("floo_1")).toEqual({ "useagent.run": "run_1" });
  });

  test("only a top-level 404 becomes the neutral absence error", async () => {
    const api = fakeFlooApi();
    await expect(provider(api).provider.get("missing")).rejects.toBeInstanceOf(SandboxNotFoundError);
    await expect(provider(api, { apiKey: "wrong" }).provider.get("missing")).rejects.toMatchObject({
      name: "FlooApiError",
      status: 401,
      code: "invalid_key",
    });
  });

  test("rejects a mismatched sandbox identity before exposing a handle", async () => {
    const api = fakeFlooApi([existing("floo_expected")]);
    const originalFetch = api.fetchImpl;
    api.fetchImpl = async (input, init) => {
      const url = new URL(input);
      if (url.pathname === "/v1/sandboxes/floo_expected") {
        return Response.json({ sandbox: existing("floo_foreign") });
      }
      return originalFetch(input, init);
    };
    await expect(provider(api).provider.get("floo_expected")).rejects.toMatchObject({
      name: "FlooApiError",
      status: 502,
      code: "sandbox_identity_mismatch",
    });
  });

  test("command composition quotes env and cwd and returns combined output", async () => {
    expect(composeFlooCommand("printf hi", "/root/work dir", { NAME: "Lenin's" })).toBe(
      "export NAME='Lenin'\\''s'; cd '/root/work dir' && (printf hi)",
    );
    const api = fakeFlooApi([existing("floo_commands")]);
    const sandbox = await provider(api).provider.get("floo_commands");
    expect(await sandbox.process.executeCommand("printf hi", "/root/work", { A: "b" }, 45)).toEqual({
      exitCode: 0,
      result: "hello\n",
    });
    expect(api.requests.find((request) => request.path === "/sandboxes/floo_commands/commands")?.body).toEqual({
      command: "export A='b'; cd '/root/work' && (printf hi)",
      timeout_seconds: 45,
      async: false,
    });
  });

  test("files round-trip and preview links carry only the tunnel token", async () => {
    const api = fakeFlooApi([existing("floo_files")]);
    const sandbox = await provider(api).provider.get("floo_files");
    await sandbox.fs.uploadFile(Buffer.from("héllo\n"), "/root/work/a.txt");
    expect((await sandbox.fs.downloadFile("/root/work/a.txt")).toString()).toBe("héllo\n");
    expect(await sandbox.fs.getFileDetails("/root/work/a.txt")).toEqual({ size: 7 });
    expect(await sandbox.getPreviewLink(3000)).toEqual({
      url: "https://floo_files-3000.preview.getfloo.com",
      token: "token-3000",
      headers: { "x-floo-tunnel-token": "token-3000" },
    });
    await expect(sandbox.getPreviewLink(4000)).rejects.toThrow(
      "Floo preview port 4000 was not declared when sandbox floo_files was created",
    );
  });

  test("process sessions are tracked in the server process and deleted commands are killed", async () => {
    const api = fakeFlooApi([existing("floo_sessions")]);
    const sandbox = await provider(api).provider.get("floo_sessions");
    await sandbox.process.createSession("session_1");
    const started = await sandbox.process.executeSessionCommand(
      "session_1",
      { command: "sleep 10", runAsync: true },
      30,
    );
    expect(started).toEqual({
      cmdId: "cmd_1",
      output: "ran: sleep 10",
      stdout: "ran: sleep 10",
      stderr: "",
      exitCode: 0,
    });
    expect(await sandbox.process.getSession("session_1")).toEqual({
      sessionId: "session_1",
      commands: [{ id: "cmd_1", exitCode: 0 }],
    });
    expect(await sandbox.process.getSessionCommandLogs("session_1", "cmd_1")).toEqual({
      output: "ran: sleep 10",
      stdout: "ran: sleep 10",
      stderr: "",
    });
    await sandbox.process.sendSessionCommandInput?.("session_1", "cmd_1", "yes\n");
    expect(api.requests.at(-1)?.body).toEqual({ data: "eWVzCg==", encoding: "base64" });
    await sandbox.process.deleteSession("session_1");
    expect(api.requests.at(-1)?.method).toBe("DELETE");
    expect(api.requests.at(-1)?.path).toBe("/sandboxes/floo_sessions/commands/cmd_1");
    expect(await sandbox.process.listSessions?.()).toEqual([]);
  });

  test("PTY requests a remote terminal and forwards output, input, and resize", async () => {
    const api = fakeFlooApi([existing("floo_pty")]);
    const sandbox = await provider(api).provider.get("floo_pty");
    const output: string[] = [];
    const terminal = await sandbox.process.createPty({
      id: "terminal_1",
      cols: 100,
      rows: 40,
      cwd: "/root/work",
      envs: { TERM: "xterm-256color" },
      onData: (data) => {
        output.push(Buffer.from(data).toString());
      },
    });
    await terminal.waitForConnection();
    expect(api.requests.find((request) => request.path === "/sandboxes/floo_pty/commands")?.body).toEqual({
      command: "export TERM='xterm-256color'; cd '/root/work' && (exec ${SHELL:-/bin/sh} -l)",
      timeout_seconds: 86400,
      async: true,
      pty: { cols: 100, rows: 40 },
    });
    await terminal.sendInput("pwd\r");
    await terminal.resize(120, 50);
    await terminal.kill();
    expect(await terminal.waitForTermination()).toEqual({ exitCode: 137 });
    expect(output).toEqual(["ran: export TERM='xterm-256color'; cd '/root/work' && (exec ${SHELL:-/bin/sh} -l)"]);
    expect(api.requests.some((request) => request.path.endsWith("/input"))).toBe(true);
    expect(api.requests.some((request) => request.path.endsWith("/resize"))).toBe(true);
  });

  test("PTY forwards independently growing cumulative stdout and stderr once", async () => {
    const api = fakeFlooApi([existing("floo_mixed_output")]);
    const originalFetch = api.fetchImpl;
    const snapshots = [
      { stdout: "out 1\n", stderr: "err 1\n", status: "running" },
      { stdout: "out 1\nout 2\n", stderr: "err 1\n", status: "running" },
      { stdout: "out 1\nout 2\n", stderr: "err 1\nerr 2\n", status: "completed" },
    ];
    let poll = 0;
    api.fetchImpl = async (input, init) => {
      const url = new URL(input);
      const commandPath = "/v1/sandboxes/floo_mixed_output/commands/cmd_1";
      if ((init.method ?? "GET") === "GET" && url.pathname === commandPath) {
        const snapshot = snapshots[Math.min(poll, snapshots.length - 1)]!;
        return Response.json({
          command: {
            id: "cmd_1",
            status: snapshot.status,
            ...(snapshot.status === "completed" ? { exit_code: 0 } : {}),
          },
        });
      }
      if ((init.method ?? "GET") === "GET" && url.pathname === `${commandPath}/logs`) {
        const snapshot = snapshots[Math.min(poll, snapshots.length - 1)]!;
        poll += 1;
        return Response.json({ stdout: snapshot.stdout, stderr: snapshot.stderr });
      }
      return originalFetch(input, init);
    };
    const sandbox = await provider(api).provider.get("floo_mixed_output");
    const output: string[] = [];
    const terminal = await sandbox.process.createPty({
      id: "terminal_mixed_output",
      cols: 80,
      rows: 24,
      onData: (data) => {
        output.push(Buffer.from(data).toString());
      },
    });

    expect(await terminal.waitForTermination()).toEqual({ exitCode: 0 });
    expect(output).toEqual(["out 1\nerr 1\n", "out 2\n", "err 2\n"]);
  });

  test("start resumes a stopped workspace and delete clears its durable labels", async () => {
    const api = fakeFlooApi([existing("floo_lifecycle", "stopped")]);
    const labels = memorySandboxLabelStore();
    await labels.write("floo_lifecycle", { owner: "run_1" });
    const sandbox = await provider(api, {}, labels).provider.get("floo_lifecycle");
    expect(sandbox.state).toBe("archived");
    await sandbox.start();
    expect(sandbox.state).toBe("started");
    expect(api.requests.some((request) => request.path === "/sandboxes/floo_lifecycle/start")).toBe(true);
    await sandbox.delete();
    expect(sandbox.state).toBe("deleted");
    expect((await labels.read(["floo_lifecycle"])).size).toBe(0);
  });

  test("list follows cursors and inventory counts literal neutral states", async () => {
    const api = fakeFlooApi([
      existing("floo_ready", "ready"),
      existing("floo_stopped", "stopped"),
      existing("floo_pending", "creating"),
    ], { pageSize: 1 });
    const floo = provider(api).provider;
    const ids: string[] = [];
    for await (const sandbox of floo.list()) ids.push(sandbox.id);
    expect(ids).toEqual(["floo_ready", "floo_stopped", "floo_pending"]);
    expect(await floo.inventory?.()).toEqual({ activeSandboxes: 1, pausedSandboxes: 1 });
    expect(flooSandboxState("failed")).toBe("error");
    expect(flooSandboxState("unknown")).toBe("pending");
  });
});
