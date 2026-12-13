import { describe, expect, test } from "bun:test";
import type { SandboxHandle } from "../sandboxes/provider";
import { dispatchRuntimeCommand, registerRuntimeTurnSocket } from "./runtime-dispatch";
import type { RuntimeSocket } from "./runtime-rpc-socket";
import { RuntimeRpcError } from "./runtime-v2-wire";

const sandbox = { id: "sandbox-dispatch" } as SandboxHandle;
const command = { type: "run.interrupt", commandId: "c1", threadId: "t1", runId: "r1" };

function socket(call: RuntimeSocket["call"]): RuntimeSocket & { closed: number } {
  const value = { closed: 0, call, async stream() {}, close() { value.closed += 1; } };
  return value;
}

describe("runtime command dispatch", () => {
  test("uses the turn's subscribed socket for its own thread, else a one-shot socket it closes", async () => {
    const turn = socket(async () => ({ sequence: 7 }));
    const withdraw = registerRuntimeTurnSocket(sandbox.id, "t1", turn);
    const opened: RuntimeSocket[] = [];
    const open = async () => {
      const oneShot = socket(async () => ({ sequence: 8 }));
      opened.push(oneShot);
      return oneShot;
    };
    try {
      await expect(dispatchRuntimeCommand(sandbox, command, new AbortController().signal, { open: open as never })).resolves.toEqual({ sequence: 7 });
      expect(opened).toHaveLength(0);
      await expect(dispatchRuntimeCommand(sandbox, { ...command, threadId: "t2" }, new AbortController().signal, { open: open as never }))
        .resolves.toEqual({ sequence: 8 });
      expect(opened).toHaveLength(1);
      expect((opened[0] as ReturnType<typeof socket>).closed).toBe(1);
    } finally {
      withdraw();
    }
  });

  test("a lost turn socket retries once on a fresh one; the runtime's own refusal is not retried", async () => {
    const lost = registerRuntimeTurnSocket(sandbox.id, "t1", socket(async () => { throw new Error("The provider stream closed"); }));
    try {
      await expect(dispatchRuntimeCommand(sandbox, command, new AbortController().signal, {
        open: (async () => socket(async () => ({ sequence: 9 }))) as never,
      })).resolves.toEqual({ sequence: 9 });
    } finally {
      lost();
    }
    const refusal = new RuntimeRpcError("orchestration.dispatchCommand", "OrchestrationV2DispatchCommandError", "refused", undefined, []);
    const refused = registerRuntimeTurnSocket(sandbox.id, "t1", socket(async () => { throw refusal; }));
    try {
      await expect(dispatchRuntimeCommand(sandbox, command, new AbortController().signal, {
        open: (async () => { throw new Error("must not reopen"); }) as never,
      })).rejects.toBe(refusal);
    } finally {
      refused();
    }
  });

  test("a runtime that never answers does not hold the caller", async () => {
    const controller = new AbortController();
    const waiting = dispatchRuntimeCommand(sandbox, command, controller.signal, {
      open: (async () => socket(() => new Promise(() => {}))) as never,
    });
    controller.abort(new Error("turn aborted"));
    await expect(waiting).rejects.toThrow("turn aborted");
  });

  test("a send wrapper writes after a one-shot socket opens, and a refusal leaves the command unsent", async () => {
    const steps: string[] = [];
    const oneShot = socket(async () => { steps.push("write"); return { sequence: 10 }; });
    const open = async () => { steps.push("open"); return oneShot; };
    const refusal = new Error("fenced");
    await expect(dispatchRuntimeCommand(sandbox, command, new AbortController().signal, {
      open: open as never,
      sendWithin: async () => { steps.push("fence"); throw refusal; },
    })).rejects.toBe(refusal);
    expect(steps).toEqual(["open", "fence"]);
    expect(oneShot.closed).toBe(1);

    steps.length = 0;
    await expect(dispatchRuntimeCommand(sandbox, command, new AbortController().signal, {
      open: open as never,
      sendWithin: async (send) => {
        steps.push("lock");
        const sent = send();
        steps.push("unlock");
        return sent;
      },
    })).resolves.toEqual({ sequence: 10 });
    expect(steps).toEqual(["open", "lock", "write", "unlock"]);
  });

  test("a turn socket that fails while the send wrapper finishes falls back through the wrapper again", async () => {
    const steps: string[] = [];
    const lost = registerRuntimeTurnSocket(sandbox.id, "t1", socket(async () => { throw new Error("The provider stream closed"); }));
    try {
      await expect(dispatchRuntimeCommand(sandbox, command, new AbortController().signal, {
        open: (async () => socket(async () => ({ sequence: 13 }))) as never,
        sendWithin: async (send) => {
          steps.push("fence");
          const sent = send();
          await Bun.sleep(5);
          return sent;
        },
      })).resolves.toEqual({ sequence: 13 });
      expect(steps).toEqual(["fence", "fence"]);
    } finally {
      lost();
    }
  });

  test("a send wrapper guards a turn's own socket too, and a refusal does not fall back", async () => {
    const sent: unknown[] = [];
    const withdraw = registerRuntimeTurnSocket(sandbox.id, "t1", socket(async (_tag, payload) => {
      sent.push(payload);
      return { sequence: 11 };
    }));
    try {
      await expect(dispatchRuntimeCommand(sandbox, command, new AbortController().signal, {
        open: (async () => { throw new Error("must not open"); }) as never,
        sendWithin: async () => { throw new Error("fenced"); },
      })).rejects.toThrow("fenced");
      expect(sent).toEqual([]);
    } finally {
      withdraw();
    }
  });

  test("an invalid receipt is an error", async () => {
    await expect(dispatchRuntimeCommand(sandbox, command, new AbortController().signal, {
      open: (async () => socket(async () => ({}))) as never,
    })).rejects.toThrow("invalid dispatch receipt");
  });
});
