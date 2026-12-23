// Claude Code reads its settings when its process starts, and the runtime keeps that process for
// the chat's next turn, longer still while it has background work: a chat with a job of Claude
// Code's own scheduler could run on without CLAUDE_RUN_POLICY for as long as the job repeats. So
// each thread is stamped with the policy its session started on, and a turn that finds another, or
// none, detaches the idle session first; the next one resumes the same chat on the new settings.
import { createHash } from "node:crypto";
import { CLAUDE_RUN_POLICY } from "../provider-gateway/claude-run-policy";
import type { SandboxHandle } from "../sandboxes/provider";
import { errorMessage } from "../util/error-message";
import { RUNTIME_ENVIRONMENT_HOME } from "./runtime-environment";
import { reloadRetainedSession } from "./runtime-session-stop";

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const POLICY_REVISION = sha256(JSON.stringify(CLAUDE_RUN_POLICY));
const STAMP_DIR = `${RUNTIME_ENVIRONMENT_HOME}/caches/claude-policy-sessions`;

export async function reloadClaudeSessionOnPolicyChange(input: {
  readonly sandbox: SandboxHandle;
  readonly signal: AbortSignal;
  readonly threadId: string;
  readonly threadExists: boolean;
  readonly reload?: typeof reloadRetainedSession;
}): Promise<void> {
  const { sandbox, signal, threadId, threadExists } = input;
  const stamp = JSON.stringify(`${STAMP_DIR}/${sha256(threadId)}`);
  const run = (command: string) => sandbox.process.executeCommand(command, undefined, undefined, 10);
  try {
    if ((await run(`test "$(cat ${stamp} 2>/dev/null)" = ${POLICY_REVISION}`)).exitCode === 0) return;
    const reloaded = await (input.reload ?? reloadRetainedSession)({
      sandbox, signal, threadId, threadExists,
      change: "Claude Code settings", changed: true, revision: POLICY_REVISION,
    });
    // A declined detach leaves the reload owed, so the next turn tries again.
    if (!reloaded) return;
    // Renamed into place, so a link there is replaced and never written through.
    const stamped = await run(
      `mkdir -p ${JSON.stringify(STAMP_DIR)} && next=$(mktemp ${JSON.stringify(`${STAMP_DIR}/next.XXXXXX`)}) && ` +
        `printf %s ${POLICY_REVISION} > "$next" && mv -f "$next" ${stamp}`,
    );
    if (stamped.exitCode !== 0) throw new Error("the stamp was not written");
  } catch (error) {
    signal.throwIfAborted();
    // The turn is worth more than the reload: it runs on the session as it is, and the next one tries again.
    console.warn(`[runtime] ${threadId} keeps the Claude Code settings its session started on:`, errorMessage(error));
  }
}
