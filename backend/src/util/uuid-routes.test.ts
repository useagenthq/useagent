import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { artifactRoutes } from "../artifacts/routes";
import type { AppEnv } from "../http";
import { knowledgeRoutes } from "../knowledge/routes";
import { projectsRoutes } from "../projects/routes";
import { schedulesRoutes } from "../schedules/routes";
import { skillsRoutes } from "../skills/routes";
import { tasksRoutes } from "../tasks/routes";
import { uploadRoutes } from "../uploads/routes";

const VALID_UUID = "550e8400-e29b-41d4-a716-446655440000";

function appFor(routes: Hono<AppEnv>, userId: string | null = "test-user"): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    c.set("orgId", "test-org");
    c.set("userId", userId);
    c.set("identitySource", "dev");
    await next();
  });
  app.route("/", routes);
  return app;
}

async function expectResponse(response: Response, status: number, body: string): Promise<void> {
  expect(response.status).toBe(status);
  expect(await response.text()).toBe(body);
}

describe("route UUID guards", () => {
  test("tasks reject a malformed project filter before querying", async () => {
    const response = await appFor(tasksRoutes).request("/?project_id=not-a-uuid");
    await expectResponse(response, 404, '{"error":"not_found"}');
  });

  test("task mutation routes preserve their malformed-id not-found contract", async () => {
    const app = appFor(tasksRoutes);
    for (const [method, body] of [
      ["PATCH", JSON.stringify({ status: "done" })],
      ["DELETE", undefined],
    ] as const) {
      const response = await app.request("/not-a-uuid", {
        method,
        headers: body ? { "content-type": "application/json" } : undefined,
        body,
      });
      await expectResponse(response, 404, '{"error":"task not found"}');
    }
  });

  test("task creation treats a malformed project id as a missing project", async () => {
    const response = await appFor(tasksRoutes).request("/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Test task", project_id: "not-a-uuid" }),
    });
    await expectResponse(response, 404, '{"error":"project not found"}');
  });

  test("projects reject a malformed project id before querying", async () => {
    const response = await appFor(projectsRoutes).request("/not-a-uuid", { method: "PATCH" });
    await expectResponse(response, 404, '{"error":"project not found"}');
  });

  test("skills reject malformed ids before querying", async () => {
    const app = appFor(skillsRoutes);
    for (const [method, path] of [
      ["PATCH", "/not-a-uuid"],
      ["DELETE", "/not-a-uuid"],
      ["POST", "/not-a-uuid/run"],
    ] as const) {
      const response = await app.request(path, { method });
      await expectResponse(response, 404, '{"error":"skill not found"}');
    }
  });

  test("schedules reject malformed ids without swallowing preview", async () => {
    const app = appFor(schedulesRoutes);
    for (const [method, path] of [
      ["PATCH", "/not-a-uuid"],
      ["POST", "/not-a-uuid/run-now"],
      ["GET", "/not-a-uuid/history"],
      ["DELETE", "/not-a-uuid"],
    ] as const) {
      const response = await app.request(path, { method });
      await expectResponse(response, 404, '{"error":"schedule not found"}');
    }

    const preview = await app.request("/preview");
    await expectResponse(preview, 400, '{"error":"cron must be a valid 5-field expression"}');
  });

  test("artifacts reject malformed ids and preserve the runs route", async () => {
    const app = appFor(artifactRoutes);
    await expectResponse(await app.request("/not-a-uuid"), 404, '{"error":"not found"}');
    await expectResponse(
      await app.request("/not-a-uuid/content"),
      404,
      '{"error":"not found"}',
    );
    await expectResponse(
      await app.request("/not-a-uuid/content", { method: "HEAD" }),
      404,
      "",
    );
    await expectResponse(
      await app.request(`/${VALID_UUID}/proposals/not-a-uuid/accept`, { method: "POST" }),
      404,
      '{"error":"not found"}',
    );
    await expectResponse(
      await app.request(`/${VALID_UUID}/proposals/not-a-uuid/dismiss`, { method: "POST" }),
      404,
      '{"error":"not found"}',
    );
  });

  test("uploads reject malformed ids before querying", async () => {
    const app = appFor(uploadRoutes);
    await expectResponse(
      await app.request("/not-a-uuid", { method: "DELETE" }),
      404,
      '{"error":"not found"}',
    );
    await expectResponse(
      await app.request("/not-a-uuid/content"),
      404,
      '{"error":"not found"}',
    );
  });

  test("uploads authenticate before validating malformed ids", async () => {
    const app = appFor(uploadRoutes, null);
    for (const [method, path] of [
      ["DELETE", "/not-a-uuid"],
      ["GET", "/not-a-uuid/content"],
    ] as const) {
      const response = await app.request(path, { method });
      await expectResponse(response, 401, '{"error":"authenticated user required"}');
    }
  });

  test("knowledge rejects malformed ids without swallowing search", async () => {
    const app = appFor(knowledgeRoutes);
    for (const [method, path, body] of [
      ["GET", "/documents/not-a-uuid", undefined],
      ["GET", "/documents/not-a-uuid/revisions", undefined],
      ["POST", "/documents/not-a-uuid/publish", undefined],
      ["POST", "/documents/not-a-uuid/archive", undefined],
      ["PATCH", "/not-a-uuid", JSON.stringify({ pinned: true })],
      ["DELETE", "/not-a-uuid", undefined],
    ] as const) {
      const response = await app.request(path, { method, body });
      const expected = path.startsWith("/documents/")
        ? '{"error":"document not found"}'
        : '{"error":"record not found"}';
      await expectResponse(response, 404, expected);
    }

    const search = await app.request("/search", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    await expectResponse(search, 400, '{"error":"`query` is required"}');
  });

  test("knowledge publish treats a malformed revision id as missing", async () => {
    const response = await appFor(knowledgeRoutes).request(`/documents/${VALID_UUID}/publish`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ revisionId: "not-a-uuid" }),
    });
    await expectResponse(response, 404, '{"error":"document or revision not found"}');
  });
});
