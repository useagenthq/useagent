import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as operationRegistry from "./operation-registry";
import * as runAuthorization from "./run-authorization";
import { handleMcpMessage, knowledgeMcpRoutes } from "./mcp";
import { mintToolToken, type ToolTokenClaims } from "./token";

const claims: ToolTokenClaims = {
  orgId: "org-1",
  userId: "user-1",
  threadId: "thread-1",
  runId: "run-1",
  scope: "run",
  exp: Date.now() + 60_000,
};

const spies: Array<{ mockRestore(): void }> = [];

afterEach(() => {
  while (spies.length > 0) spies.pop()?.mockRestore();
});

function mockToolExecution(): Error {
  const thrown = new Error("Authorization: Bearer abcdefghijklmnop");
  spies.push(
    spyOn(operationRegistry, "executeRegisteredGatewayTool").mockImplementation(
      async (_claims, name) => {
        if (name === "task_list") throw thrown;
        return {
          matched: true,
          result: { content: [{ type: "text", text: "normal result" }] },
        };
      },
    ),
  );
  return thrown;
}

describe("MCP tool execution errors", () => {
  test("returns a safe tool error with the request id and logs the real error", async () => {
    mockToolExecution();
    const logged = spyOn(console, "error").mockImplementation(() => {});
    spies.push(logged);

    const response = await handleMcpMessage(claims, {
      jsonrpc: "2.0",
      id: "throwing-call",
      method: "tools/call",
      params: { name: "task_list", arguments: {} },
    });

    expect(response).toEqual({
      jsonrpc: "2.0",
      id: "throwing-call",
      result: {
        content: [{
          type: "text",
          text: "task_list hit an unexpected server error, so its result is unknown. Check the current state before trying again.",
        }],
        isError: true,
      },
    });
    expect(JSON.stringify(response)).not.toContain("abcdefghijklmnop");
    expect(logged).toHaveBeenCalledTimes(1);
    expect(logged.mock.calls[0]?.[0]).toContain(
      '[gateway] tool "task_list" failed: Error: Authorization: Bearer <redacted>',
    );
    expect(logged.mock.calls[0]?.[0]).not.toContain("abcdefghijklmnop");
  });

  test("answers the other calls in an HTTP batch when one tool throws", async () => {
    mockToolExecution();
    spies.push(spyOn(console, "error").mockImplementation(() => {}));
    spies.push(
      spyOn(runAuthorization, "resolveToolRunIdentity").mockResolvedValue(claims),
    );

    const token = mintToolToken({
      orgId: claims.orgId,
      userId: claims.userId,
      threadId: claims.threadId,
      runId: claims.runId,
      scope: claims.scope,
    }, 60_000);
    const response = await knowledgeMcpRoutes.request("/", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify([
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "task_list", arguments: {} },
        },
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "skill_activate", arguments: {} },
        },
      ]),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([
      {
        jsonrpc: "2.0",
        id: 1,
        result: {
          content: [{
            type: "text",
            text: "task_list hit an unexpected server error, so its result is unknown. Check the current state before trying again.",
          }],
          isError: true,
        },
      },
      {
        jsonrpc: "2.0",
        id: 2,
        result: { content: [{ type: "text", text: "normal result" }] },
      },
    ]);
  });
});
