import { describe, expect, test } from "bun:test";
import { flooApiConfig, flooPlugin } from "./plugin";

describe("Floo plugin", () => {
  test("declares its deployment identity and root runtime", () => {
    expect(flooPlugin.kind).toBe("floo");
    expect(flooPlugin.label).toBe("Floo");
    expect(flooPlugin.credentialEnv).toBe("FLOO_API_KEY");
    expect(flooPlugin.credentialRequired).toBe(true);
    expect(flooPlugin.templateEnv).toBe("FLOO_SNAPSHOT");
    expect(flooPlugin.baseImageResources).toEqual({ cpu: 4, memory: 4 });
    expect(flooPlugin.runtime).toEqual({
      home: "/root",
      workdir: "/root/work",
      bunExecutable: "/usr/local/bin/bun",
    });
    expect(flooPlugin.runsAsRoot).toBe(true);
  });

  test("validates credentials through the read-only Floo API", async () => {
    const calls: Array<{ url: string; method: string; authorization: string | null }> = [];
    await flooPlugin.validateCredential!(
      { apiKey: "floo_key", snapshotName: " image_123 " },
      {
        fetchImpl: async (url, init) => {
          const headers = new Headers(init.headers);
          calls.push({
            url,
            method: init.method ?? "GET",
            authorization: headers.get("authorization"),
          });
          return new Response("{}", { status: 200 });
        },
      },
    );
    expect(calls).toEqual([
      {
        url: "https://api.getfloo.com/v1/me",
        method: "GET",
        authorization: "Bearer floo_key",
      },
      {
        url: "https://api.getfloo.com/v1/images/image_123",
        method: "GET",
        authorization: "Bearer floo_key",
      },
    ]);
  });

  test("config uses the public endpoint and eight literal default tunnels", () => {
    expect(flooApiConfig("floo_key", {})).toEqual({
      apiKey: "floo_key",
      apiUrl: "https://api.getfloo.com",
      previewPorts: [3000, 3001, 3002, 3003, 5173, 6080, 8000, 8080],
    });
    expect(flooApiConfig("floo_key", {
      FLOO_API_URL: "https://floo.example.test/",
      FLOO_PREVIEW_PORTS: " 4000, 5173 ",
    })).toEqual({
      apiKey: "floo_key",
      apiUrl: "https://floo.example.test",
      previewPorts: [4000, 5173],
    });
  });

  test("config rejects invalid or excessive tunnel declarations", () => {
    for (const value of [
      "0",
      "65536",
      "3000,3000",
      "1,2,3,4,5,6,7,8,9",
      "not-a-port",
    ]) {
      expect(() => flooApiConfig("floo_key", { FLOO_PREVIEW_PORTS: value })).toThrow(
        "FLOO_PREVIEW_PORTS must contain at most 8 unique ports from 1 to 65535",
      );
    }
  });

  test("the optional snapshot is an image id", () => {
    expect(flooPlugin.template({})).toBe("");
    expect(flooPlugin.template({ FLOO_SNAPSHOT: " image_123 " })).toBe("image_123");
  });

  test("preview auth and host checks are provider-owned", () => {
    expect(flooPlugin.previewAuthHeaders("tunnel-token")).toEqual({
      "x-floo-tunnel-token": "tunnel-token",
    });
    expect(flooPlugin.previewAuthHeaders("")).toEqual({});
    expect(flooPlugin.previewHostProblem(new URL("https://port-3000.preview.getfloo.com"), {})).toBeNull();
    expect(flooPlugin.previewHostProblem(new URL("http://port-3000.preview.getfloo.com"), {})).toBe(
      "Codex exec-server preview is outside the Floo preview domain",
    );
    expect(flooPlugin.previewHostProblem(new URL("https://getfloo.com.evil.example"), {})).toBe(
      "Codex exec-server preview is outside the Floo preview domain",
    );
    expect(flooPlugin.previewHostProblem(
      new URL("https://port-4000.floo.internal.example"),
      { FLOO_PREVIEW_DOMAIN: "floo.internal.example" },
    )).toBeNull();
  });
});
