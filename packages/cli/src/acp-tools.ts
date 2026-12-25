import type { SessionUpdate, ToolCallStatus, ToolKind } from "@agentclientprotocol/sdk";
import type { NativeFrame } from "@useagent/agent-client/wire";

const ACP_TOOL_TITLE_LIMIT = 120;

export interface AcpToolSnapshot {
  readonly toolCallId: string;
  readonly name: string;
  readonly title: string;
  readonly kind: ToolKind;
  readonly status: ToolCallStatus;
}

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;

const firstString = (...values: unknown[]): string | null => {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
};

function bounded(value: string): string {
  const compact = value.replace(/\s+/g, " ").trim();
  if (compact.length <= ACP_TOOL_TITLE_LIMIT) return compact;
  return `${compact.slice(0, ACP_TOOL_TITLE_LIMIT - 3).trimEnd()}...`;
}

const SECRET_LIKE =
  /(?:authorization|bearer|cookie|password|passwd|secret|api[_-]?key|token|private[_-]?key)/i;
const TOKEN_LIKE =
  /(?:sk-|ghp_|gho_|github_pat_|AKIA|xox)|[A-Za-z0-9+/_=-]{32,}/i;

function compactValue(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const compact = value.replace(/\s+/g, " ").trim();
  return compact || null;
}

function safePath(value: unknown): string | null {
  const compact = compactValue(value);
  if (!compact || compact.includes("@") || /^[a-z][a-z\d+.-]*:/i.test(compact)) return null;
  return SECRET_LIKE.test(compact) || TOKEN_LIKE.test(compact) ? null : compact;
}

function safePattern(value: unknown): string | null {
  const compact = compactValue(value);
  if (!compact || SECRET_LIKE.test(compact) || TOKEN_LIKE.test(compact)) return null;
  return compact;
}

function safeProgram(value: unknown): string | null {
  const command = compactValue(value);
  if (!command) return null;
  const tokens = command.match(/(?:[^\s"'\\]+|"(?:\\.|[^"])*"|'[^']*')+/g) ?? [];
  const first = tokens.find((token) => !/^[A-Za-z_][A-Za-z\d_]*=/.test(token));
  if (!first) return null;
  const program = first.replace(/^['"]|['"]$/g, "").split(/[\\/]/).at(-1) ?? "";
  if (!/^[A-Za-z0-9._+-]+$/.test(program)) return null;
  return SECRET_LIKE.test(program) || TOKEN_LIKE.test(program) ? null : program;
}

function safeHost(value: unknown): string | null {
  const compact = compactValue(value);
  if (!compact) return null;
  try {
    const parsed = new URL(compact);
    if (!/^https?:$/.test(parsed.protocol) || !parsed.host) return null;
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return null;
  }
}

function toolKind(name: string): ToolKind {
  const value = name.toLowerCase().split(/(?:__|[./:])/).at(-1)!.replace(/-/g, "_");
  if (/^(read|read_file|view|view_file|cat)$/.test(value)) return "read";
  if (/^(edit|edit_file|write|write_file|patch|apply_patch|create_file|delete|move|rename)$/.test(value)) {
    return "edit";
  }
  if (/^(bash|shell|exec|execute|exec_command|command|terminal|run_command|write_stdin)$/.test(value)) {
    return "execute";
  }
  if (/^(search|grep|rg|find|glob|list_files|web_search|websearch)$/.test(value)) return "search";
  if (/^(fetch|webfetch|web_fetch|http_get|download)$/.test(value)) return "fetch";
  if (/^(think|reason|reasoning|todowrite|update_plan)$/.test(value)) return "think";
  return "other";
}

function mainArgument(name: string, input: Record<string, unknown> | null): string | null {
  if (!input) return null;
  const kind = toolKind(name);
  if (kind === "execute") return safeProgram(firstString(input.command, input.cmd, input.script));
  if (kind === "read" || kind === "edit") {
    return safePath(firstString(input.file_path, input.filePath, input.path, input.filename));
  }
  if (kind === "search") return safePattern(firstString(input.query, input.pattern, input.path));
  if (kind === "fetch") return safeHost(firstString(input.url, input.uri));
  return null;
}

function title(name: string, input: Record<string, unknown> | null): string {
  const displayName = bounded(name || "tool");
  const argument = mainArgument(name, input);
  return bounded(argument ? `${displayName}: ${argument}` : displayName);
}

function partStatus(eventType: string, state: Record<string, unknown> | null): ToolCallStatus {
  if (eventType.endsWith(".error")) return "failed";
  if (eventType.endsWith(".completed")) return "completed";
  const explicit = firstString(state?.status)?.toLowerCase();
  if (explicit === "error" || explicit === "failed") return "failed";
  if (explicit === "completed") return "completed";
  if (eventType === "part.tool" && (!explicit || explicit === "pending")) return "pending";
  return "in_progress";
}

function toolPart(frame: NativeFrame): AcpToolSnapshot | null {
  const toolCallId = frame.native.partId ?? frame.native.callId;
  if (!frame.eventType.startsWith("part.tool") || !toolCallId) return null;
  const payload = record(frame.payload);
  const state = record(payload?.state);
  const name = firstString(payload?.tool, payload?.name) ?? "tool";
  const input = record(state?.input) ?? record(payload?.input);
  return {
    toolCallId,
    name,
    title: title(name, input),
    kind: toolKind(name),
    status: partStatus(frame.eventType, state),
  };
}

function t3Tool(frame: NativeFrame): AcpToolSnapshot | null {
  if (!frame.eventType.startsWith("t3.activity.tool.") || !frame.native.callId) return null;
  const activity = record(frame.payload);
  const payload = record(activity?.payload);
  if (frame.eventType === "t3.activity.tool.progress" && payload?.taskId) return null;
  const data = record(payload?.data);
  const item = record(data?.item) ?? data;
  const name = firstString(payload?.toolName, item?.toolName, payload?.name, item?.name) ?? "tool";
  const input = record(item?.arguments) ?? record(payload?.arguments) ?? record(payload?.input);
  const nestedStatus = firstString(item?.status, payload?.status)?.toLowerCase();
  const failed = /\.(?:error|failed|denied)$/.test(frame.eventType) ||
    nestedStatus === "error" || nestedStatus === "failed" ||
    activity?.tone === "error";
  const completed = frame.eventType.endsWith(".completed");
  return {
    toolCallId: frame.native.callId,
    name,
    title: title(name, input),
    kind: toolKind(name),
    status: failed ? "failed" : completed ? "completed" : "in_progress",
  };
}

/**
 * Project the native tool rows recognized by frontend/components/chat/timeline.ts
 * without importing frontend code. Child-session rows stay in their own pane.
 */
export function acpToolSnapshot(frame: NativeFrame): AcpToolSnapshot | null {
  if (frame.native.parentSessionId !== null) return null;
  return toolPart(frame) ?? t3Tool(frame);
}

export class AcpToolState {
  readonly #seen = new Map<
    string,
    Pick<AcpToolSnapshot, "name" | "title" | "status"> & { seq: number }
  >();
  readonly #childSessions = new Set<string>();

  project(frame: NativeFrame): SessionUpdate | null {
    const sessionId = frame.native.sessionId;
    // Pi stamps its own session as the parent on child lifecycle rows, so only a
    // different session id names a child.
    const parentId = frame.native.parentSessionId;
    if (parentId && sessionId && parentId !== sessionId) this.#childSessions.add(sessionId);
    if (sessionId && this.#childSessions.has(sessionId)) return null;
    const next = acpToolSnapshot(frame);
    if (!next) return null;
    const prior = this.#seen.get(next.toolCallId);
    if (prior && frame.seq <= prior.seq) return null;
    const name = prior && next.name === "tool" ? prior.name : next.name;
    let nextTitle = next.title;
    if (prior && next.name === "tool") {
      const payload = record(frame.payload);
      const nested = record(payload?.payload);
      const data = record(nested?.data);
      const item = record(data?.item) ?? data;
      const state = record(payload?.state);
      const input = frame.eventType.startsWith("part.tool")
        ? record(state?.input) ?? record(payload?.input)
        : record(item?.arguments) ?? record(nested?.arguments) ?? record(nested?.input);
      nextTitle = mainArgument(name, input) ? title(name, input) : prior.title;
    }
    const titleValue = prior && name === prior.name && nextTitle === bounded(name) && prior.title !== bounded(name)
      ? prior.title
      : nextTitle;
    const ranks: Record<string, number> = { pending: 0, in_progress: 1, completed: 2, failed: 2 };
    const status = prior && (ranks[next.status] ?? 0) < (ranks[prior.status] ?? 0)
      ? prior.status
      : next.status;
    this.#seen.set(next.toolCallId, { name, title: titleValue, status, seq: frame.seq });
    if (!prior) {
      return {
        sessionUpdate: "tool_call",
        toolCallId: next.toolCallId,
        title: titleValue,
        kind: next.kind,
        status,
      };
    }
    const titleChanged = prior.title !== titleValue;
    const statusChanged = prior.status !== status;
    if (!titleChanged && !statusChanged) return null;
    return {
      sessionUpdate: "tool_call_update",
      toolCallId: next.toolCallId,
      ...(titleChanged ? { title: titleValue } : {}),
      ...(statusChanged ? { status } : {}),
    };
  }

  closingUpdates(status: "completed" | "failed"): SessionUpdate[] {
    const updates: SessionUpdate[] = [];
    for (const [toolCallId, prior] of this.#seen) {
      if (prior.status === "completed" || prior.status === "failed") continue;
      this.#seen.set(toolCallId, { ...prior, status });
      updates.push({ sessionUpdate: "tool_call_update", toolCallId, status });
    }
    return updates;
  }
}
