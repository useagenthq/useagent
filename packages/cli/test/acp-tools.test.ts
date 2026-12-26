import { describe, expect, test } from "bun:test";
import type { NativeFrame } from "@useagent/agent-client/wire";
import {
  AcpToolState,
  acpToolSnapshot,
} from "../src/acp-tools";

function frame(
  eventType: string,
  payload: unknown,
  options: {
    partId?: string | null;
    callId?: string | null;
    parentSessionId?: string | null;
    provider?: string;
    sessionId?: string | null;
    seq?: number;
  } = {},
): NativeFrame {
  return {
    schemaVersion: 1,
    eventId: "event-1",
    seq: options.seq ?? 1,
    provider: options.provider ?? "opencode",
    eventType,
    native: {
      sessionId: options.sessionId === undefined ? "root" : options.sessionId,
      parentSessionId: options.parentSessionId ?? null,
      messageId: "message-1",
      partId: options.partId === undefined ? "part-1" : options.partId,
      callId: options.callId === undefined ? "call-1" : options.callId,
    },
    payload,
  };
}

describe("ACP tool mapping", () => {
  test("maps tool part statuses and prefers state input", () => {
    const input = { type: "tool", tool: "read", input: { path: "old.ts" }, state: { status: "pending", input: { file_path: "src/new.ts" } } };
    expect(acpToolSnapshot(frame("part.tool", input))).toEqual({
      toolCallId: "part-1", name: "read", title: "read: src/new.ts", kind: "read", status: "pending",
    });
    expect(acpToolSnapshot(frame("part.tool.running", { ...input, state: { status: "running", input: { file_path: "src/new.ts" } } }))?.status).toBe("in_progress");
    expect(acpToolSnapshot(frame("part.tool.updated", input))?.status).toBe("in_progress");
    expect(acpToolSnapshot(frame("part.tool.completed", input))?.status).toBe("completed");
    expect(acpToolSnapshot(frame("part.tool.error", input))?.status).toBe("failed");
    expect(acpToolSnapshot(frame("part.tool", { tool: "read", state: { status: "completed" } }))?.status).toBe("completed");
    expect(acpToolSnapshot(frame("part.tool", { tool: "read", state: { status: "failed" } }))?.status).toBe("failed");
    expect(acpToolSnapshot(frame("part.tool", { tool: "edit", input: { path: "src/fallback.ts" } }))?.title)
      .toBe("edit: src/fallback.ts");
  });

  test("maps obvious tool kinds and unknown names", () => {
    const cases = [
      ["read_file", "read"],
      ["apply_patch", "edit"],
      ["functions.exec_command", "execute"],
      ["grep", "search"],
      ["webfetch", "fetch"],
      ["todowrite", "think"],
      ["unlisted_tool", "other"],
    ] as const;
    expect(cases.map(([tool]) => acpToolSnapshot(frame("part.tool", { tool }))?.kind))
      .toEqual(cases.map(([, kind]) => kind));
  });

  test("shows safe targets and omits secret-like, URL, and token-like targets", () => {
    expect(acpToolSnapshot(frame("part.tool", {
      tool: "bash", state: { input: { command: "psql postgresql://admin:hunter2@db/prod" } },
    }))?.title).toBe("bash: psql");
    expect(acpToolSnapshot(frame("part.tool", {
      tool: "bash", state: { input: { command: "FOO=1 mysql -pS3cr3t" } },
    }))?.title).toBe("bash: mysql");
    expect(acpToolSnapshot(frame("part.tool", {
      tool: "webfetch", state: { input: { url: "https://hooks.slack.com/services/T/B/XXXX" } },
    }))?.title).toBe("webfetch: https://hooks.slack.com");
    expect(acpToolSnapshot(frame("part.tool", {
      tool: "search", state: { input: { pattern: "sk-abcdefghijklmnopqrstuvwxyz123456" } },
    }))?.title).toBe("search");
    expect(acpToolSnapshot(frame("part.tool", {
      tool: "read", state: { input: { path: "https://admin@example.test/private" } },
    }))?.title).toBe("read");
    expect(acpToolSnapshot(frame("part.tool", {
      tool: "edit", state: { input: { path: `src/${"a".repeat(32)}.ts` } },
    }))?.title).toBe("edit");
  });

  test("caps a safe tool title at 120 characters", () => {
    const path = "part.txt/part.txt/part.txt/part.txt/part.txt/part.txt/part.txt/part.txt/part.txt/part.txt/part.txt/part.txt/part.txt/part.txt/part.txt/file.ts";
    expect(acpToolSnapshot(frame("part.tool", {
      tool: "read", state: { input: { path } },
    }))?.title).toBe("read: part.txt/part.txt/part.txt/part.txt/part.txt/part.txt/part.txt/part.txt/part.txt/part.txt/part.txt/part.txt/par...");
  });

  test("rejects non-tool, identity-free, and child-session parts", () => {
    expect(acpToolSnapshot(frame("part.text", { text: "hello" }))).toBeNull();
    expect(acpToolSnapshot(frame("part.tool", { tool: "read" }, { partId: null, callId: null }))).toBeNull();
    expect(acpToolSnapshot(frame("part.tool", { tool: "read" }, { parentSessionId: "root" }))).toBeNull();
  });

  test("uses the Pi call id when a tool part has no part id", () => {
    const started = frame("part.tool", {
      tool: "bash", input: { command: "/usr/bin/bun test" }, state: { status: "running" },
    }, { provider: "pi", partId: null, callId: "pi-call", seq: 1 });
    const completed = frame("part.tool.completed", {
      tool: "bash", input: { command: "/usr/bin/bun test" }, state: { status: "completed" },
    }, { provider: "pi", partId: null, callId: "pi-call", seq: 2 });
    const state = new AcpToolState("run-1");
    expect(state.project(started)).toEqual({
      sessionUpdate: "tool_call", toolCallId: "run-1:pi-call", title: "bash: bun", kind: "execute", status: "in_progress",
    });
    expect(state.project(completed)).toEqual({
      sessionUpdate: "tool_call_update", toolCallId: "run-1:pi-call", status: "completed",
    });
  });

  test("maps T3 lifecycle by stable call id including nested failure", () => {
    const started = frame("t3.activity.tool.started", {
      kind: "tool.started",
      payload: { toolName: "webfetch", data: { item: { arguments: { url: "https://example.test/quote" } } } },
    }, { provider: "t3", partId: "activity-start", callId: "tool-1" });
    const progress = frame("t3.activity.tool.progress", {
      kind: "tool.progress", payload: { toolName: "webfetch" },
    }, { provider: "t3", partId: "activity-progress", callId: "tool-1" });
    const completed = frame("t3.activity.tool.completed", {
      kind: "tool.completed", payload: { toolName: "webfetch", status: "completed" },
    }, { provider: "t3", partId: "activity-done", callId: "tool-1" });
    const failed = frame("t3.activity.tool.completed", {
      kind: "tool.completed", payload: { data: { item: { toolName: "mcp", status: "failed" } } },
    }, { provider: "t3", partId: "activity-failed", callId: "tool-2" });
    expect(acpToolSnapshot(started)).toEqual({
      toolCallId: "tool-1", name: "webfetch", title: "webfetch: https://example.test", kind: "fetch", status: "in_progress",
    });
    expect(acpToolSnapshot(progress)?.status).toBe("in_progress");
    expect(acpToolSnapshot(completed)?.status).toBe("completed");
    expect(acpToolSnapshot(failed)?.status).toBe("failed");
    expect(acpToolSnapshot(frame("t3.activity.tool.error", {
      tone: "neutral", payload: { toolName: "bash" },
    }, { provider: "t3", callId: "tool-3" }))?.status).toBe("failed");
    expect(acpToolSnapshot(frame("t3.activity.tool.progress", {
      tone: "error", payload: { toolName: "bash" },
    }, { provider: "t3", callId: "tool-4" }))?.status).toBe("failed");
    expect(acpToolSnapshot(frame("t3.activity.tool.started", {}, { provider: "t3", callId: null }))).toBeNull();
  });

  /** A row of the hosted runtime, as `backend/src/engines/runtime-v2-view.ts` builds it. */
  const hosted = (phase: "updated" | "completed", payload: Record<string, unknown>, tone = "tool") =>
    acpToolSnapshot(frame(`t3.activity.tool.${phase}`, { kind: `tool.${phase}`, tone, payload }, { provider: "t3", partId: "activity-1", callId: "tool-1" }));

  test("names a hosted command by its program and an edit by its file, which carry no tool name", () => {
    const command = (line: string) => hosted("updated", {
      title: null, status: "running", itemType: "command_execution", data: { input: { command: line }, item: { id: "tool-1", command: line } },
    });
    expect(command("sed -i 's/red/green/' index.html")).toMatchObject({ name: "bash", title: "bash: sed", kind: "execute", status: "in_progress" });
    // Codex hands every command to a shell, and many step into a folder first.
    expect(command(`/bin/bash -lc "python3 - <<'PY'\nprint(1)\nPY"`)?.title).toBe("bash: python3");
    expect(command("cd /root/work/app && FOO=1 bun test")?.title).toBe("bash: bun");
    expect(command(`/bin/bash -lc 'cd /root/work/app\ncd packages && npm ci'`)?.title).toBe("bash: npm");
    expect(command("cd /root/work/app")?.title).toBe("bash: cd");
    // The server cuts a command at 4,000 characters, and its closing quote with it.
    const cut = (line: string) => command(`${line}\n${"print(1)\n".repeat(500)}`.slice(0, 4_000))?.title;
    expect(cut(`/bin/bash -lc 'python3 - <<'"'"'PY'"'"'`)).toBe("bash: python3");
    expect(cut(`/bin/bash -lc "cd /root/work/app && python3 - <<'PY'`)).toBe("bash: python3");

    const edited = (...paths: string[]) => hosted("completed", {
      title: null, status: "completed", itemType: "file_change", data: { files: paths.map((path) => ({ path, kind: "update" })) },
    });
    expect(edited("/root/work/useagenthq/demo-useagent/README.md"))
      .toMatchObject({ name: "edit", title: "edit: /root/work/useagenthq/demo-useagent/README.md", kind: "edit", status: "completed" });
    expect(edited("/root/work/a.ts", "/root/work/b.ts", "/root/work/c.ts")?.title).toBe("edit: /root/work/a.ts and 2 more");
    expect(edited()?.title).toBe("edit");
    expect(hosted("updated", { status: "running", itemType: "dynamic_tool_call", toolName: "file_search", data: { arguments: { pattern: "**/*.ts" } } }))
      .toMatchObject({ title: "file_search: **/*.ts", kind: "search" });
  });

  test("does not call a stopped or refused call completed", () => {
    const ended = (status: string) => hosted("completed", { status, itemType: "command_execution", data: { input: { command: "bun test" } } })?.status;
    expect(ended("completed")).toBe("completed");
    for (const status of ["failed", "interrupted", "cancelled", "declined", "denied", "rejected"]) expect([status, ended(status)]).toEqual([status, "failed"]);
  });

  test("cuts a long title between characters", () => {
    const title = acpToolSnapshot(frame("part.tool", { tool: "read", state: { input: { path: `${"a.".repeat(55)}😀.txt` } } }))?.title;
    expect(title).toEndWith("a.😀...");
    expect(title?.isWellFormed()).toBe(true);
  });
});

describe("ACP tool state", () => {
  test("emits one creation and patches only changed title or status", () => {
    const state = new AcpToolState("run-1");
    const pending = frame("part.tool", { tool: "bash", state: { status: "pending" } });
    expect(state.project(pending)).toEqual({
      sessionUpdate: "tool_call", toolCallId: "run-1:part-1", title: "bash", kind: "execute", status: "pending",
    });
    expect(state.project(pending)).toBeNull();
    expect(state.project(frame("part.tool.running", {
      tool: "bash", state: { status: "running", input: { command: "bun test" } },
    }, { seq: 2 }))).toEqual({
      sessionUpdate: "tool_call_update", toolCallId: "run-1:part-1", title: "bash: bun", status: "in_progress",
    });
    expect(state.project(frame("part.tool.completed", {
      tool: "bash", state: { status: "completed", input: { command: "bun test" } },
    }, { seq: 3 }))).toEqual({
      sessionUpdate: "tool_call_update", toolCallId: "run-1:part-1", status: "completed",
    });
    expect(state.project(frame("part.tool.completed", {
      tool: "bash", state: { status: "completed", input: { command: "bun test" } },
    }, { seq: 4 }))).toBeNull();
  });

  test("emits a title-only patch when later input adds a safe target", () => {
    const state = new AcpToolState("run-1");
    state.project(frame("part.tool.running", { tool: "read", state: { status: "running" } }));
    expect(state.project(frame("part.tool.running", {
      tool: "read", state: { status: "running", input: { path: "src/later.ts" } },
    }, { seq: 2 }))).toEqual({
      sessionUpdate: "tool_call_update", toolCallId: "run-1:part-1", title: "read: src/later.ts",
    });
  });

  test("does not regress status or discard a richer title", () => {
    const state = new AcpToolState("run-1");
    state.project(frame("part.tool.running", {
      tool: "read", state: { status: "running", input: { path: "src/kept.ts" } },
    }));
    expect(state.project(frame("part.tool", {
      tool: "read", state: { status: "pending" },
    }, { seq: 2 }))).toBeNull();
    expect(state.project(frame("part.tool.completed", {
      state: { status: "completed" },
    }, { seq: 3 }))).toEqual({
      sessionUpdate: "tool_call_update", toolCallId: "run-1:part-1", status: "completed",
    });
  });

  test("keeps the prior tool name when a terminal frame omits it", () => {
    const state = new AcpToolState("run-1");
    state.project(frame("part.tool.running", {
      tool: "bash", state: { status: "running", input: { command: "bun test" } },
    }));
    expect(state.project(frame("part.tool.completed", {
      state: { status: "completed" },
    }, { seq: 2 }))).toEqual({
      sessionUpdate: "tool_call_update", toolCallId: "run-1:part-1", status: "completed",
    });
  });

  test("uses the prior tool name with a newly available safe target", () => {
    const state = new AcpToolState("run-1");
    state.project(frame("part.tool.running", { tool: "bash", state: { status: "running" } }));
    expect(state.project(frame("part.tool.running", {
      state: { status: "running", input: { command: "bun test" } },
    }, { seq: 2 }))).toEqual({
      sessionUpdate: "tool_call_update", toolCallId: "run-1:part-1", title: "bash: bun",
    });
  });

  test("learns child session ids and ignores T3 child task progress", () => {
    const state = new AcpToolState("run-1");
    expect(state.project(frame("session.started", {}, {
      partId: null, callId: null, parentSessionId: "root", sessionId: "child",
    }))).toBeNull();
    expect(state.project(frame("part.tool", { tool: "read", input: { path: "child.ts" } }, {
      sessionId: "child", partId: "child-tool", callId: "child-call", seq: 2,
    }))).toBeNull();

    state.project(frame("part.tool.running", { tool: "task", state: { status: "running" } }, {
      partId: "spawn", callId: "spawn", seq: 3,
    }));
    expect(state.project(frame("t3.activity.tool.progress", {
      payload: { taskId: "spawn", toolName: "bash" },
    }, { provider: "t3", partId: null, callId: "spawn", seq: 4 }))).toBeNull();
  });

  test("keeps root tools after a Pi child row stamped with its own session as parent", () => {
    const state = new AcpToolState("run-1");
    expect(state.project(frame("part.subtask", { childSessionId: "child-1" }, {
      provider: "pi", sessionId: "root", parentSessionId: "root", partId: null, callId: "child-1", seq: 1,
    }))).toBeNull();
    expect(state.project(frame("part.tool", { tool: "read", input: { path: "src/app.ts" } }, {
      provider: "pi", sessionId: "root", partId: null, callId: "pi-call-1", seq: 2,
    }))).toEqual({
      sessionUpdate: "tool_call",
      toolCallId: "run-1:pi-call-1",
      title: "read: src/app.ts",
      kind: "read",
      status: "pending",
    });
  });

  test("closes every open tool exactly once", () => {
    const state = new AcpToolState("run-1");
    state.project(frame("part.tool.running", { tool: "read", state: { status: "running" } }));
    expect(state.closingUpdates("failed")).toEqual([
      { sessionUpdate: "tool_call_update", toolCallId: "run-1:part-1", status: "failed" },
    ]);
    expect(state.closingUpdates("failed")).toEqual([]);
  });
});
