import { describe, expect, test } from "bun:test";
import { bus, channel, type BusEvent } from "../worker-events";
import { sseResponse } from "../util/sse";
import type { ApiStep } from "./repo";
import { startRunEventStream, type RunEventReplay } from "./run-events-stream";

const DEADLINE_MS = 1_000;
const QUEUE_DRAIN_DEADLINE_MS = 10_000;
const decoder = new TextDecoder();

function deferred<T>(): {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(reason: unknown): void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

async function beforeDeadline<T>(
  promise: Promise<T>,
  deadlineMs = DEADLINE_MS,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("test deadline exceeded")), deadlineMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function readToEnd(reader: {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
}): Promise<string> {
  let body = "";
  while (true) {
    const result = await beforeDeadline(reader.read());
    if (result.done) return body;
    if (result.value) body += decoder.decode(result.value, { stream: true });
  }
}

async function readThroughStepFrames(
  reader: { read(): Promise<{ done: boolean; value?: Uint8Array }> },
  expected: number,
): Promise<string> {
  const marker = "event: step\n";
  let body = "";
  let count = 0;
  let searchFrom = 0;
  while (count < expected) {
    const result = await beforeDeadline(reader.read(), QUEUE_DRAIN_DEADLINE_MS);
    if (result.done) throw new Error(`stream ended after ${count} of ${expected} step frames`);
    if (!result.value) continue;
    body += decoder.decode(result.value, { stream: true });
    while (true) {
      const found = body.indexOf(marker, searchFrom);
      if (found < 0) break;
      count += 1;
      searchFrom = found + marker.length;
    }
  }
  return body;
}

function responseFor(replay: RunEventReplay): {
  controller: AbortController;
  response: Response;
} {
  const controller = new AbortController();
  const response = sseResponse(
    { signal: controller.signal, member: { orgId: "org-1", userId: null }, heartbeatMs: 60_000 },
    (stream) => startRunEventStream(stream, "run-1", -1, replay),
  );
  return { controller, response };
}

function step(id: string, idx: number): ApiStep {
  return {
    id,
    run_id: "run-1",
    idx,
    kind: "task",
    label: id,
    chip: null,
    code_json: null,
    created_at: "2026-12-01T00:00:00.000Z",
  };
}

function replayWith(overrides: Partial<RunEventReplay> = {}): RunEventReplay {
  return {
    steps: async () => [],
    nativeFrames: async () => [],
    run: async () => ({ status: "running" }),
    ...overrides,
  };
}

async function expectReplayFailure(
  replay: RunEventReplay,
): Promise<void> {
  const errors: unknown[][] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args);
  };

  let controller: AbortController | undefined;
  try {
    const opened = responseFor(replay);
    controller = opened.controller;
    const { response } = opened;
    const reader = response.body!.getReader();
    await readToEnd(reader);

    expect(errors).toHaveLength(1);
    expect(String(errors[0]![0])).toContain("[run-events] stream run-1 failed:");
  } finally {
    controller?.abort();
    console.error = originalError;
  }
}

describe("run event stream", () => {
  test("closes and handles the rejection when step replay fails", async () => {
    await expectReplayFailure(replayWith({
      steps: async () => {
        throw new Error("step replay failed");
      },
    }));
  });

  test("closes and handles the rejection when native replay fails", async () => {
    await expectReplayFailure(replayWith({
      nativeFrames: async () => {
        throw new Error("native replay failed");
      },
    }));
  });

  test("logs a replay rejection after the live queue exceeds 20,000 events", async () => {
    const pendingSteps = deferred<ApiStep[]>();
    const logged = deferred<void>();
    const errors: unknown[][] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args);
      logged.resolve();
    };

    let controller: AbortController | undefined;
    try {
      const opened = responseFor(replayWith({ steps: () => pendingSteps.promise }));
      controller = opened.controller;
      const { response } = opened;
      const reader = response.body!.getReader();
      const liveStep = step("live", 0);
      for (let i = 0; i < 20_001; i++) {
        bus.emit(channel("run-1"), { type: "step", step: liveStep });
      }
      pendingSteps.reject(new Error("step replay failed after overflow"));

      await readToEnd(reader);
      await beforeDeadline(logged.promise);
      expect(errors).toHaveLength(1);
      expect(String(errors[0]![0])).toContain("[run-events] stream run-1 failed:");
    } finally {
      controller?.abort();
      console.error = originalError;
    }
  });

  test("closes without logging when the live queue exceeds 20,000 events", async () => {
    const pendingSteps = deferred<ApiStep[]>();
    const errors: unknown[][] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args);
    };

    let controller: AbortController | undefined;
    try {
      const opened = responseFor(replayWith({
        steps: () => pendingSteps.promise,
        nativeFrames: async () => [],
        run: async () => null,
      }));
      controller = opened.controller;
      const reader = opened.response.body!.getReader();
      for (let i = 0; i < 20_001; i++) {
        bus.emit(channel("run-1"), {
          type: "step",
          step: step(`live-${i}`, i),
        } satisfies BusEvent);
      }
      pendingSteps.resolve([]);

      const body = await beforeDeadline(readToEnd(reader));
      expect(body).not.toContain("event: step\n");
      expect(errors).toEqual([]);
    } finally {
      controller?.abort();
      console.error = originalError;
    }
  });

  test("keeps the stream open when the live queue holds exactly 20,000 events", async () => {
    const pendingSteps = deferred<ApiStep[]>();
    const { controller, response } = responseFor(replayWith({ steps: () => pendingSteps.promise }));
    try {
      const reader = response.body!.getReader();
      for (let i = 0; i < 20_000; i++) {
        bus.emit(channel("run-1"), { type: "step", step: step(`live-${i}`, i) });
      }
      pendingSteps.resolve([]);

      const body = await readThroughStepFrames(reader, 20_000);
      bus.emit(channel("run-1"), { type: "end", status: "completed" });
      const completeBody = body + await readToEnd(reader);
      const doneFrame = "event: done\ndata: {\"id\":\"run-1\",\"status\":\"completed\"}\n\n";
      expect(completeBody.endsWith(doneFrame)).toBe(true);
    } finally {
      controller.abort();
    }
  });

  test("replays steps in order, sends done, and closes for a completed run", async () => {
    const first = step("step-1", 0);
    const second = step("step-2", 1);
    const { controller, response } = responseFor(replayWith({
      steps: async () => [first, second],
      run: async () => ({ status: "completed" }),
    }));

    try {
      const body = await readToEnd(response.body!.getReader());
      const firstFrame = `event: step\ndata: ${JSON.stringify(first)}\n\n`;
      const secondFrame = `event: step\ndata: ${JSON.stringify(second)}\n\n`;
      const doneFrame = "event: done\ndata: {\"id\":\"run-1\",\"status\":\"completed\"}\n\n";
      expect(body.indexOf(firstFrame)).toBeGreaterThanOrEqual(0);
      expect(body.indexOf(secondFrame)).toBeGreaterThan(body.indexOf(firstFrame));
      expect(body.indexOf(doneFrame)).toBeGreaterThan(body.indexOf(secondFrame));
    } finally {
      controller.abort();
    }
  });
});
