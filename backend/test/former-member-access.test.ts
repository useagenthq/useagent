import { afterAll, describe, expect, test } from "bun:test";
import { forgetLiveThreadSandbox, rememberLiveThreadSandbox } from "../src/engines/sandbox-runtime";
import { createGatewayApp } from "../src/gateway-app";
import { mintApprovalCapability } from "../src/knowledge/gateway/approval-capability";
import { setIntegrationToolServiceForTest } from "../src/knowledge/gateway/integration-tools";
import { mintToolToken } from "../src/knowledge/gateway/token";
import { createProviderGatewayRoutes } from "../src/provider-gateway/routes";
import { previewViewPrefix } from "../src/runs/preview-capability";
import type { SandboxHandle } from "../src/sandboxes/provider";
import { ENDINGS, membershipGone, people, runningTurn, type Turn } from "./former-member";
import { fetchApi, json } from "./helpers";
import { ensureMember } from "./members";

// Someone who is no longer in a workspace has nothing of it left: no tool, no
// model call, no approval and no preview link of their turn there serves them,
// from the moment the membership ends, in that workspace only.

const gateway = createGatewayApp();
const searchedBy: string[] = [];
/** Runs inside the next app search, before it answers. */
let duringSearch: (() => Promise<unknown>) | null = null;
setIntegrationToolServiceForTest({
  list: async ({ userId }) => {
    searchedBy.push(userId);
    const during = duringSearch;
    duringSearch = null;
    await during?.();
    return [];
  },
  execute: async () => ({}),
});
const page = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("the app") });
const served: string[] = [];
afterAll(() => {
  setIntegrationToolServiceForTest(null);
  page.stop(true);
  for (const threadId of served) forgetLiveThreadSandbox(threadId);
});

/** The status of one model call of the turn, and whether it reached the provider. */
async function modelCall({ id, orgId, userId }: Turn, scope: "run" | "thread"): Promise<[status: number, sent: number]> {
  let sent = 0;
  const response = await createProviderGatewayRoutes({
    verifyToken: () => ({ orgId, userId, threadId: id, issuedRunId: id, engine: "opencode", provider: "openrouter", scope, exp: Date.now() + 60_000 }),
    resolveCredential: async () => ({ value: "member-key-123456", source: "user_connection" }),
    beginAudit: async () => undefined,
    finishAudit: async () => undefined,
    fetchUpstream: async () => {
      sent += 1;
      return Response.json({ choices: [{ message: { content: "hi" } }] });
    },
  }).request("/openrouter/v1/chat/completions", {
    method: "POST", body: JSON.stringify({ model: "anthropic/claude-sonnet-4", messages: [{ role: "user", content: "hi" }] }),
  });
  await response.text();
  return [response.status, sent];
}

function mcp({ id, orgId, userId }: Turn, body: object): Promise<Response> {
  const token = mintToolToken({ orgId, userId, threadId: id, runId: id }, 60_000);
  return Promise.resolve(gateway.request("/api/mcp/knowledge", {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body),
  }));
}
const search = (id: number) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "integration_actions_search", arguments: { query: "send" } } });

/** What each way into the workspace gives the turn and its member now. */
async function reach(turn: Turn) {
  const { id, orgId, userId } = turn;
  searchedBy.length = 0;
  const personalApp = await mcp(turn, search(1));
  const args = { id: "routine-1" };
  const { capability } = await mintApprovalCapability({ orgId, userId, threadId: id, runId: id, toolName: "automation_delete", arguments: args });
  const approval = await json<{ approved?: boolean }>("/api/internal/gateway-approval/consume", {
    method: "POST",
    headers: { authorization: `Bearer ${mintToolToken({ orgId, userId, threadId: id, runId: id }, 60_000)}` },
    body: { toolName: "automation_delete", arguments: { ...args, approvalCapability: capability } },
  });
  served.push(id);
  rememberLiveThreadSandbox(id, { id: "box", getPreviewLink: async () => ({ url: page.url.origin }) } as unknown as SandboxHandle);
  const view = async (kind: "port" | "desktop", port: number, path: string) => {
    const response = await fetchApi(`${previewViewPrefix(`/api/${kind}-proxy`, { orgId, userId, threadId: id, port, kind })}${path}`);
    return [response.status, response.status === 200 ? await response.text() : await response.json()];
  };
  return {
    tool: (await mcp(turn, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status,
    personalApp: [personalApp.status, searchedBy.length],
    modelByRun: await modelCall(turn, "run"),
    modelByThread: await modelCall(turn, "thread"),
    approval: [approval.status, approval.body.approved ?? false],
    preview: await view("port", 3000, "/"),
    desktop: await view("desktop", 6080, "/app/ui.js"),
  };
}

const ALL = {
  tool: 200, personalApp: [200, 1], modelByRun: [200, 1], modelByThread: [200, 1], approval: [200, true],
  preview: [200, "the app"], desktop: [200, "the app"],
};
const REFUSED = { error: "not_a_member", message: "You are no longer a member of this workspace." };
const NOTHING = {
  tool: 403, personalApp: [403, 0], modelByRun: [403, 0], modelByThread: [403, 0], approval: [403, false],
  preview: [403, REFUSED], desktop: [403, REFUSED],
};

describe("the running turn of a person who is no longer in the workspace", () => {
  test("is served nothing the moment the membership is gone, and everything again once they are invited back; their other workspace never notices", async () => {
    const all = await people("former-calls");
    expect(await reach(all.here)).toEqual(ALL);
    expect(await reach(all.elsewhere)).toEqual(ALL);

    await membershipGone(all);
    expect(await reach(all.here)).toEqual(NOTHING);
    expect(await reach(all.elsewhere)).toEqual(ALL);

    await ensureMember(all.here.orgId, all.userId);
    expect(await reach(all.here)).toEqual(ALL);
  });

  test("a removal while a tool call is under way: the call finishes, nothing after it starts", async () => {
    const all = await people("former-midcall");
    searchedBy.length = 0;
    duringSearch = async () => expect((await ENDINGS.removed(all)).status).toBe(200);
    const response = await mcp(all.here, [search(1), search(2)]);
    const answers = (await response.json()) as { error?: { message: string } }[];
    expect(answers.map((answer) => answer.error?.message ?? "answered")).toEqual(["answered", "inactive_capability"]);
    expect(searchedBy).toEqual([all.userId]);
    expect((await mcp(all.here, search(3))).status).toBe(403);
  });

  test("work without a person has no membership to lose", async () => {
    const all = await people("former-server");
    const id = await runningTurn(all.here.orgId, null);
    const turn = { id, orgId: all.here.orgId, userId: "" };
    await membershipGone(all);
    expect((await mcp(turn, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(200);
    expect(await modelCall(turn, "run")).toEqual([200, 1]);
  });
});
