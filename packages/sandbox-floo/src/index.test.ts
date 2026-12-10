import { describe, expect, test } from "bun:test";
import { sandboxProviderConformance } from "@useagent/sandbox-contract/conformance";
import { flooApiConfig, flooPlugin, flooSandboxProvider, type FlooFetch } from "./index";

const config = flooApiConfig("floo_test_key", {});

/** An in-memory Floo sandbox API speaking the wire shape: a JSON line, then bytes. */
function fakeFlooApi(existing: string[] = []) {
  const sandboxes = new Set(existing);
  const files = new Map<string, Buffer>();
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  let created = 0;

  const answer = (fields: Record<string, unknown>, payload: Buffer = Buffer.alloc(0)): Response =>
    new Response(new Uint8Array(Buffer.concat([Buffer.from(`${JSON.stringify(fields)}\n`), payload])));

  const fetchImpl: FlooFetch = async (input, init) => {
    const name = new URL(input).pathname.split("/").pop()!;
    const body = Buffer.from(init.body as Uint8Array);
    const newline = body.indexOf(10);
    const args = JSON.parse(body.subarray(0, newline).toString("utf8")) as Record<string, unknown>;
    const payload = body.subarray(newline + 1);
    calls.push({ name, args });
    switch (name) {
      case "app":
        return answer({ app_id: "app_1" });
      case "image":
        return answer({ built: true });
      case "create": {
        const id = `sb_${++created}`;
        sandboxes.add(id);
        return answer({ sandbox_id: id });
      }
      case "list":
        return answer({ sandboxes: [...sandboxes] });
      case "session":
        return sandboxes.has(String(args.sandbox_id))
          ? answer({})
          : answer({ error: { raised: "NotFoundError", message: "no such sandbox" } });
      case "wait":
        return answer({ exit_code: null });
      case "set_tags":
      case "terminate":
        sandboxes.delete(String(args.sandbox_id));
        return answer(name === "terminate" ? { exit_code: 0 } : {});
      case "run": {
        const text = Buffer.from("hello\n");
        return answer(
          { process_id: "p_1", chunks: [[1, text.length]], ended: true, returncode: 0 },
          text,
        );
      }
      case "write":
        files.set(String(args.path), Buffer.from(payload));
        return answer({});
      case "read":
        return answer({}, files.get(String(args.path)) ?? Buffer.alloc(0));
      case "lookup": {
        const file = files.get(String(args.path));
        return answer({
          entry: file ? { kind: "file", size: file.length, mode: 0o644, is_dir: false, link: null } : null,
        });
      }
      case "tunnels":
        return answer({ tunnels: { "3000": { host: "sb-3000.example.test", port: 443 } } });
      default:
        return answer({ error: { raised: "InvalidError", message: `unknown call ${name}` } });
    }
  };
  return { fetchImpl, calls, files };
}

sandboxProviderConformance("Floo", () => ({
  provider: flooSandboxProvider(config, { fetchImpl: fakeFlooApi(["sb_existing"]).fetchImpl }),
  createOptions: { labels: { run: "r_1" } },
  createdId: "sb_1",
  existingId: "sb_existing",
  listedIds: ["sb_existing", "sb_1"],
}));

describe("flooPlugin", () => {
  test("declares the Floo credential, template and runtime layout", () => {
    expect(flooPlugin.kind).toBe("floo");
    expect(flooPlugin.label).toBe("Floo");
    expect(flooPlugin.credentialEnv).toBe("FLOO_API_KEY");
    expect(flooPlugin.template({ FLOO_SNAPSHOT: " im-abc " })).toBe("im-abc");
    expect(flooPlugin.template({})).toBe("");
    expect(flooPlugin.runtime).toEqual({ home: "/root", workdir: "/root/work" });
    expect(flooPlugin.previewAuthHeaders("anything")).toEqual({});
    expect(flooPlugin.previewHostProblem(new URL("https://sb.example.test/"), {})).toBeNull();
    expect(flooPlugin.previewHostProblem(new URL("http://sb.example.test/"), {})).toMatch(/HTTPS/);
  });

  test("config defaults to the large size and rejects unknown sizes", () => {
    expect(config.size).toBe("large");
    expect(config.apiUrl).toBe("https://api.getfloo.com");
    expect(() => flooApiConfig("k", { FLOO_SANDBOX_SIZE: "huge" })).toThrow(/FLOO_SANDBOX_SIZE/);
  });
});

describe("floo provider", () => {
  test("create declares preview ports, size and labels as tags", async () => {
    const api = fakeFlooApi();
    const provider = flooSandboxProvider(config, { fetchImpl: api.fetchImpl });
    const handle = await provider.create({ labels: { run: "r_1" }, autoDeleteInterval: 4320 });
    expect(handle.providerKind).toBe("floo");
    expect(handle.cpu).toBe(4);
    expect(handle.memory).toBe(4);
    const create = api.calls.find((call) => call.name === "create")!;
    expect(create.args.ports).toContain(3000);
    expect((create.args.ports as number[]).length).toBeLessThanOrEqual(8);
    expect(create.args.timeout).toBe(4320 * 60);
    expect(api.calls.some((call) => call.name === "set_tags")).toBe(true);
  });

  test("commands, files and preview links round-trip", async () => {
    const api = fakeFlooApi();
    const provider = flooSandboxProvider(config, { fetchImpl: api.fetchImpl });
    const handle = await provider.create();
    expect(await handle.process.executeCommand("echo hello")).toEqual({ exitCode: 0, result: "hello\n" });
    await handle.fs.uploadFile(Buffer.from("data"), "/root/work/a.txt");
    expect((await handle.fs.downloadFile("/root/work/a.txt")).toString()).toBe("data");
    expect(await handle.fs.getFileDetails("/root/work/a.txt")).toEqual({ size: 4 });
    expect(await handle.getPreviewLink(3000)).toEqual({ url: "https://sb-3000.example.test" });
    await expect(handle.getPreviewLink(9999)).rejects.toThrow(/declared at create/);
  });

  test("a named template that is not a snapshot image id fails closed", async () => {
    const provider = flooSandboxProvider(config, { fetchImpl: fakeFlooApi().fetchImpl });
    await expect(provider.create({ snapshot: "useagent-runtime" })).rejects.toThrow(/im-/);
  });

  test("validateCredential maps a refused key and never creates", async () => {
    const refused: FlooFetch = async () => new Response("no", { status: 401 });
    await expect(
      flooPlugin.validateCredential!({ apiKey: "bad" }, { fetchImpl: refused }),
    ).rejects.toMatchObject({ code: "authentication_failed" });
    const api = fakeFlooApi();
    await flooPlugin.validateCredential!({ apiKey: "good" }, { fetchImpl: api.fetchImpl });
    expect(api.calls.map((call) => call.name)).toEqual(["list"]);
  });
});
