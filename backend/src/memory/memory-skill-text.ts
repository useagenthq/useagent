import { SANDBOX_STATE_DIR } from "../sandboxes/sandbox-names";

/**
 * What every session is told once about durable memory. The sandbox is
 * throwaway and no file in it persists; the useAgent memory tools are the only
 * way to save or change a fact on demand. Without the gateway the agent has no
 * such tools and must say so instead of pretending. No em dashes (project rule
 * for user-visible strings).
 */
export const MEMORY_TURN_GUIDANCE = `<memory_rules>
Durable memory lives in UseAgent memory tools, not sandbox files (writing /root/${SANDBOX_STATE_DIR}/memory.md or any file saves nothing; sandboxes are ephemeral).
- "Team memory" blocks are recalled reference only, possibly stale.
- Search: memory_search(query); read full item: memory_read(memoryRef).
- Save durable fact: memory_remember(content, kind?, key?) (use a stable key if it may change).
- Update/drop: memory_search then memory_correct(memoryRef, content) or memory_forget(memoryRef).
- Never claim a save/update unless the tool call succeeded. Never store secrets or transient task details.
</memory_rules>
`;

/** The honest text for a session that cannot reach the memory tools. */
export const MEMORY_TURN_GUIDANCE_NO_TOOLS = `<memory_rules>
No memory tools are available here. Do not write /root/${SANDBOX_STATE_DIR}/memory.md or any sandbox file as memory; sandboxes are ephemeral. Durable facts are captured automatically when the run ends; acknowledge remember requests without claiming you saved now.
</memory_rules>
`;

/** Said in place of recalled memory when the memory service could not be reached. */
export const MEMORY_UNAVAILABLE_NOTE =
  "Team memory could not be reached for this turn; facts recorded earlier may exist but were not recalled.\n\n";
