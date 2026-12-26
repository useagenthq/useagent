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

/** One frame about one call, as far as the frame tells it. */
interface ToolRow {
  readonly toolCallId: string;
  /** null when the frame leaves it out, as a later one of the same call may. */
  readonly name: string | null;
  readonly input: Record<string, unknown> | null;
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
  // By characters: half of an emoji is not valid text, and a strict client refuses the whole message.
  return `${[...compact].slice(0, ACP_TOOL_TITLE_LIMIT - 3).join("").trimEnd()}...`;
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
  // Folder by folder: with its slashes, nearly every path in a cloud computer looks like one long token.
  return SECRET_LIKE.test(compact) || compact.split("/").some((part) => TOKEN_LIKE.test(part)) ? null : compact;
}

function safePattern(value: unknown): string | null {
  const compact = compactValue(value);
  if (!compact || SECRET_LIKE.test(compact) || TOKEN_LIKE.test(compact)) return null;
  return compact;
}

/** Codex hands every command to a shell, and many step into a folder first: the program is what comes after. */
function ownCommand(command: string): string {
  // The server cuts a long command, and the closing quote with it.
  const inShell = /^\S*sh\s+-l?c\s+(["']?)(.*?)\1?$/su.exec(command.trim())?.[2] ?? command;
  return inShell.replace(/^(?:\s*cd\s+[^\s;&|][^\n;&|]*(?:&&|[;\n]))+/u, "");
}

function safeProgram(value: unknown): string | null {
  const command = typeof value === "string" ? compactValue(ownCommand(value)) : null;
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
  if (/^(search|grep|rg|find|glob|list_files|file_search|web_search|websearch)$/.test(value)) return "search";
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

function toolPart(frame: NativeFrame): ToolRow | null {
  const toolCallId = frame.native.partId ?? frame.native.callId;
  if (!frame.eventType.startsWith("part.tool") || !toolCallId) return null;
  const payload = record(frame.payload);
  const state = record(payload?.state);
  return {
    toolCallId,
    name: firstString(payload?.tool, payload?.name),
    input: record(state?.input) ?? record(payload?.input),
    status: partStatus(frame.eventType, state),
  };
}

/** The hosted runtime's rows that carry no tool name, called as the web app calls them. */
const UNNAMED_TOOLS: Readonly<Record<string, string>> = {
  command_execution: "bash",
  file_change: "edit",
  collab_agent_tool_call: "subagent",
};

/** How the runtime ends a call that did not do its work. ACP has one word for all of them. */
const FAILED_STATUSES: ReadonlySet<string> = new Set([
  "cancelled", "declined", "denied", "error", "failed", "interrupted", "rejected",
]);

/** The files of an edit as one target: the first, and how many more. */
function editedFiles(files: unknown): Record<string, unknown> | null {
  if (!Array.isArray(files)) return null;
  const first = firstString(record(files[0])?.path);
  return first ? { path: files.length > 1 ? `${first} and ${files.length - 1} more` : first } : null;
}

function t3Tool(frame: NativeFrame): ToolRow | null {
  if (!frame.eventType.startsWith("t3.activity.tool.") || !frame.native.callId) return null;
  const activity = record(frame.payload);
  const payload = record(activity?.payload);
  if (frame.eventType === "t3.activity.tool.progress" && payload?.taskId) return null;
  const data = record(payload?.data);
  const item = record(data?.item) ?? data;
  const nestedStatus = firstString(item?.status, payload?.status)?.toLowerCase();
  const failed = /\.(?:error|failed|denied)$/.test(frame.eventType) ||
    FAILED_STATUSES.has(nestedStatus ?? "") ||
    activity?.tone === "error";
  const completed = frame.eventType.endsWith(".completed");
  return {
    toolCallId: frame.native.callId,
    name: firstString(
      payload?.toolName, item?.toolName, payload?.name, item?.name, UNNAMED_TOOLS[firstString(payload?.itemType) ?? ""],
    ),
    input: editedFiles(data?.files) ?? record(data?.input) ?? record(item?.arguments) ??
      record(payload?.arguments) ?? record(payload?.input),
    status: failed ? "failed" : completed ? "completed" : "in_progress",
  };
}

/** Child-session rows stay in their own pane. */
function toolRow(frame: NativeFrame): ToolRow | null {
  return frame.native.parentSessionId === null ? toolPart(frame) ?? t3Tool(frame) : null;
}

/**
 * Project the native tool rows recognized by frontend/components/chat/timeline.ts
 * without importing frontend code.
 */
export function acpToolSnapshot(frame: NativeFrame): AcpToolSnapshot | null {
  const row = toolRow(frame);
  if (!row) return null;
  const name = row.name ?? "tool";
  return { toolCallId: row.toolCallId, name, title: title(name, row.input), kind: toolKind(name), status: row.status };
}

export class AcpToolState {
  readonly #seen = new Map<
    string,
    Pick<AcpToolSnapshot, "name" | "title" | "status"> & { seq: number }
  >();
  readonly #childSessions = new Set<string>();

  constructor(private readonly runId: string) {}

  project(frame: NativeFrame): SessionUpdate | null {
    const sessionId = frame.native.sessionId;
    // Pi stamps its own session as the parent on child lifecycle rows, so only a
    // different session id names a child.
    const parentId = frame.native.parentSessionId;
    if (parentId && sessionId && parentId !== sessionId) this.#childSessions.add(sessionId);
    if (sessionId && this.#childSessions.has(sessionId)) return null;
    const next = toolRow(frame);
    if (!next) return null;
    const toolCallId = `${this.runId}:${next.toolCallId}`;
    const prior = this.#seen.get(toolCallId);
    if (prior && frame.seq <= prior.seq) return null;
    const name = next.name ?? prior?.name ?? "tool";
    const nextTitle = title(name, next.input);
    // A frame without a target takes none away.
    const titleValue = prior && name === prior.name && nextTitle === bounded(name) ? prior.title : nextTitle;
    const ranks: Record<string, number> = { pending: 0, in_progress: 1, completed: 2, failed: 2 };
    const status = prior && (ranks[next.status] ?? 0) < (ranks[prior.status] ?? 0)
      ? prior.status
      : next.status;
    this.#seen.set(toolCallId, { name, title: titleValue, status, seq: frame.seq });
    if (!prior) {
      return {
        sessionUpdate: "tool_call",
        toolCallId,
        title: titleValue,
        kind: toolKind(name),
        status,
      };
    }
    const titleChanged = prior.title !== titleValue;
    const statusChanged = prior.status !== status;
    if (!titleChanged && !statusChanged) return null;
    return {
      sessionUpdate: "tool_call_update",
      toolCallId,
      ...(titleChanged ? { title: titleValue } : {}),
      ...(statusChanged ? { status } : {}),
    };
  }

  finishedCall(toolCallId: string): SessionUpdate | null {
    const call = this.#seen.get(toolCallId);
    if (!call || (call.status !== "completed" && call.status !== "failed")) return null;
    return {
      sessionUpdate: "tool_call",
      toolCallId,
      title: call.title,
      kind: toolKind(call.name),
      status: call.status,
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
