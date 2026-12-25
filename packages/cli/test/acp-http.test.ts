import { describe, expect, test } from "bun:test";
import { readRunLifecycle, readThreadEvents } from "../src/acp-http";

const BASE = "https://cloud.test/root/";
const lifecycle = {
  id: "run /1",
  thread_id: "thread-1",
  status: "failed" as const,
  cancelled: true,
};

describe("ACP HTTP readers", () => {
  test("readRunLifecycle sends the lifecycle URL and bearer header and decodes the response", async () => {
    const controller = new AbortController();
    const result = await readRunLifecycle({
      baseUrl: BASE,
      apiKey: "uak_literal",
      runId: lifecycle.id,
      signal: controller.signal,
      fetch: async (input, init) => {
        expect(input).toBe("https://cloud.test/root/api/runs/run%20%2F1?view=lifecycle");
        expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer uak_literal");
        expect(new Headers(init?.headers).get("Accept")).toBe("application/json");
        expect(init?.signal).toBe(controller.signal);
        return Response.json(lifecycle);
      },
    });
    expect(result).toEqual(lifecycle);
  });

  test("readRunLifecycle rejects a non-OK response", async () => {
    await expect(readRunLifecycle({
      baseUrl: BASE,
      apiKey: "uak_literal",
      runId: lifecycle.id,
      signal: new AbortController().signal,
      fetch: async () => new Response("unavailable", { status: 503 }),
    })).rejects.toThrow("GET run lifecycle returned HTTP 503");
  });

  test("readRunLifecycle rejects malformed JSON", async () => {
    await expect(readRunLifecycle({
      baseUrl: BASE,
      apiKey: "uak_literal",
      runId: lifecycle.id,
      signal: new AbortController().signal,
      fetch: async () => new Response("not-json", { status: 200 }),
    })).rejects.toBeInstanceOf(SyntaxError);
  });

  test("readRunLifecycle rejects a decoded lifecycle for a different run", async () => {
    await expect(readRunLifecycle({
      baseUrl: BASE,
      apiKey: "uak_literal",
      runId: lifecycle.id,
      signal: new AbortController().signal,
      fetch: async () => Response.json({ ...lifecycle, id: "other-run" }),
    })).rejects.toThrow("GET run lifecycle returned an invalid body");
  });

  test("readRunLifecycle forwards abort to fetch", async () => {
    const controller = new AbortController();
    const requested = Promise.withResolvers<AbortSignal>();
    const result = readRunLifecycle({
      baseUrl: BASE,
      apiKey: "uak_literal",
      runId: lifecycle.id,
      signal: controller.signal,
      fetch: async (_input, init) => new Promise((_resolve, reject) => {
        const signal = init?.signal as AbortSignal;
        requested.resolve(signal);
        signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
      }),
    });
    expect(await requested.promise).toBe(controller.signal);
    controller.abort();
    await expect(result).rejects.toMatchObject({ name: "AbortError" });
  });

  test("readThreadEvents rejects an OK response without a stream body", async () => {
    await expect(readThreadEvents({
      baseUrl: BASE,
      apiKey: "uak_literal",
      threadId: "thread-1",
      runId: "run-1",
      signal: new AbortController().signal,
      onFrame() {},
      fetch: async () => new Response(null, { status: 204 }),
    })).rejects.toThrow("GET thread-events returned HTTP 204");
  });
});
