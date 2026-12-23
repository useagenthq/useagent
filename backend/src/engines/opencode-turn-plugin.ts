// The OpenCode plugin every sandbox gets, named by the config the backend writes.
// It keeps two promises a run needs:
//
// 1. A prompt waits for the gateway's tools. The runtime stops an idle OpenCode
//    server a few minutes after a turn, and a fresh server connects to its MCP
//    servers in the background: a prompt admitted before that is told the
//    gateway's tools "are no longer available and must not be called".
// 2. Subagents run in the foreground, and the model is offered nothing else. A run
//    ends with the engine's turn, and an agent left in the background reports to a
//    turn no run follows. Calls made in one message still run side by side.
import { TOOL_GATEWAY_SERVER_NAME } from "../knowledge/gateway/descriptor";

/** The longest a turn waits for the gateway's tools: what the runtime gives a tool
 *  server to come back after a pause. Past it the prompt goes out without them. */
const TOOLS_READY_WITHIN_MS = 15_000;
const TOOLS_POLL_MS = 25;

/** The plugin's folder (OpenCode loads a configured plugin from a folder, never from
 *  a file), beside the other files that are the product's own. */
const PLUGIN_FOLDER = ".useagent/opencode-turn";
/** The same folder as ~/.config/opencode/opencode.json names it. */
export const OPENCODE_TURN_PLUGIN_ENTRY = `../../${PLUGIN_FOLDER}`;

const OPENCODE_TURN_PLUGIN = `const server = ${JSON.stringify(TOOL_GATEWAY_SERVER_NAME)};

export default {
  // OpenCode turns plugins on by id, and of two with one id the first found wins. An id made
  // from where the file lies is this file's alone: a copy of it elsewhere has another.
  id: "useagent.turn." + new URL(import.meta.url).pathname,
  setup: async (ctx) => {
    // Connected is not enough: OpenCode lists a server's tools a moment later.
    const waiting = async (clock) => {
      const servers = (await ctx.mcp.list()).data;
      const status = servers.find((item) => item.name === server)?.status.status;
      if (clock.late || (status !== "pending" && status !== "connected")) return false;
      if (status === "pending") return true;
      // A tool's id starts with its server's name, and so may another server's name.
      const others = servers.filter((item) => item.name.startsWith(server + "_")).map((item) => item.name + "_");
      return !(await ctx.tool.list()).some(({ id }) => id.startsWith(server + "_") && !others.some((other) => id.startsWith(other)));
    };
    await ctx.session.hook("prompt", async ({ sessionID }) => {
      const clock = { late: false };
      const ready = async () => {
        if (!(await waiting(clock)) || clock.late) return;
        // A subagent's prompt: the turn it belongs to has waited already.
        if ((await ctx.session.get({ sessionID })).parentID) return;
        while (!clock.late && (await waiting(clock))) await new Promise((resolve) => setTimeout(resolve, ${TOOLS_POLL_MS}));
      };
      // A clock of its own: one of the questions above may itself get no answer.
      let timer;
      const deadline = new Promise((resolve) => {
        timer = setTimeout(() => {
          clock.late = true;
          console.warn("[useagent] prompt sent before the gateway's tools were ready");
          resolve();
        }, ${TOOLS_READY_WITHIN_MS});
      });
      try {
        await Promise.race([ready(), deadline]);
      } finally {
        clearTimeout(timer);
      }
    });
    // Every kind of model request, so each one offers the same tool.
    for (const request of ["context", "compaction", "generate"]) {
      await ctx.session.hook(request, ({ tools }) => {
        const tool = tools.subagent;
        if (!tool) return;
        // Another plugin may have given the tool a schema of its own.
        const { properties, required } = tool.input;
        if (properties) {
          const { background, ...kept } = properties;
          tool.input = { ...tool.input, properties: kept, ...(required && { required: required.filter((name) => name !== "background") }) };
        }
        tool.description = tool.description.split("\\n").filter((line) => !/^(Background mode|Use background) /.test(line)).join("\\n");
      });
    }
    // A call may still ask for the background: made from an older offer, or copied from
    // earlier in the chat. Waiting for that agent instead could hold the turn on work the
    // model planned to do beside it, so the call fails and the model plans again.
    await ctx.tool.hook("execute.before", (event) => {
      if (event.tool === "subagent" && event.input?.background) {
        throw new Error("This agent did not start: agents cannot run in the background here. To run it, call subagent again without background; the call returns when the agent is done. Calls made together run side by side.");
      }
    });
  },
};
`;

/** Put the plugin in place: whole or not at all, through no link, and only when it
 *  differs, because a running OpenCode server reloads its plugins on a change. */
export function openCodeTurnPluginCommand(): string {
  const content = `printf %s '${Buffer.from(OPENCODE_TURN_PLUGIN, "utf8").toString("base64")}' | base64 -d`;
  const folder = `~/${PLUGIN_FOLDER}`;
  const file = `${folder}/index.js`;
  return (
    `[ ! -L ~/.useagent ] && [ ! -L ${folder} ] && (umask 077; mkdir -p ${folder}) && ` +
    `{ { [ ! -L ${file} ] && ${content} | cmp -s - ${file}; } || ` +
    `{ next=$(mktemp ${folder}/.next.XXXXXX) && ${content} > "$next" && node -e 'require("node:fs").renameSync(process.argv[1],process.argv[2])' "$next" ${file}; }; }`
  );
}
