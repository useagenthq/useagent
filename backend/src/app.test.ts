import { describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createApp } from "./app";

const appRoutes = createApp().routes;

type Route = { method: string; path: string };

const DOCS_DIR = join(import.meta.dir, "../../docs-site/docs/api");
const TABLE_METHODS = new Set([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "ANY",
  "WS",
]);

function normalizeRoute(method: string, path: string): Route {
  const normalizedPath =
    path
      .replaceAll("`", "")
      .replace(/:([A-Za-z0-9_]+)\{[^}]+\}/g, ":$1")
      .replace(/:[A-Za-z0-9_]+/g, ":param")
      .replace(/\/{2,}/g, "/")
      .replace(/\/\*$/, "")
      .replace(/\/$/, "") || "/";
  return {
    method: method === "ANY" ? "ALL" : method === "WS" ? "GET" : method,
    path: normalizedPath,
  };
}

function routeKey(route: Route): string {
  return `${route.method} ${route.path}`;
}

// Exact raw registrations produced by app.use()/router.use(). This is a
// multiset: repeated pairs represent separate middleware handlers in app.routes.
const MIDDLEWARE_ROUTES = [
  // app.ts: frontend CORS, release compatibility, bearer auth, and org scope.
  "ALL /api/*",
  "ALL /api/*",
  "ALL /api/*",
  "ALL /api/*",
  // runners/routes.ts: runner authentication scope.
  "ALL /api/runners/*",
  // runs/operator-routes.ts: internal operator authentication.
  "ALL /api/internal/operator/*",
  // chat/routes.ts: organization scope.
  "ALL /api/chat/*",
  // lab/routes.ts: organization scope.
  "ALL /api/lab/*",
  // operator/routes.ts: organization scope and operator-only access.
  "ALL /api/operator/*",
  "ALL /api/operator/*",
  // runs/routes.ts: organization scope.
  "ALL /api/runs/*",
  // runs/spend-routes.ts: organization scope.
  "ALL /api/spend/*",
  // runs/sandbox-minutes-routes.ts: organization scope.
  "ALL /api/sandbox-minutes/*",
  // sandboxes/preference-routes.ts: organization scope and operator-only access.
  "ALL /api/sandbox-preference/*",
  "ALL /api/sandbox-preference/*",
  // capabilities/routes.ts: organization scope.
  "ALL /api/capabilities/*",
  // knowledge/gateway/approval-routes.ts: organization scope.
  "ALL /api/gateway/approvals/*",
  // artifacts/routes.ts: organization scope.
  "ALL /api/artifacts/*",
  // uploads/routes.ts: organization scope.
  "ALL /api/uploads/*",
  // runs/terminal.ts: organization scope.
  "ALL /api/runs/*",
  // runs/feedback-routes.ts: organization scope.
  "ALL /api/runs/*",
  // runs/desktop-proxy.ts: preview capability and organization scope.
  "ALL /api/desktop-proxy/*",
  "ALL /api/desktop-proxy/*",
  // runs/port-proxy.ts: preview capability and organization scope.
  "ALL /api/port-proxy/*",
  "ALL /api/port-proxy/*",
  // github/routes.ts: organization scope.
  "ALL /api/repos/*",
  // github/pulls-routes.ts: organization scope.
  "ALL /api/pulls/*",
  // runs/fleet-routes.ts: organization scope.
  "ALL /api/fleet/*",
  // dashboard/routes.ts: organization scope.
  "ALL /api/dashboard/*",
  // skills/import-routes.ts: organization scope.
  "ALL /api/skills/import/*",
  // learning/routes.ts: skill-proposal organization scope.
  "ALL /api/skills/proposals/*",
  // skills/routes.ts: organization scope.
  "ALL /api/skills/*",
  // tasks/routes.ts: organization scope.
  "ALL /api/tasks/*",
  // projects/routes.ts: organization scope.
  "ALL /api/projects/*",
  // schedules/routes.ts: organization scope on both mounted aliases.
  "ALL /api/automations/*",
  "ALL /api/schedules/*",
  // bots/routes.ts: organization scope, body limit, and rollout gate.
  "ALL /api/bots/*",
  "ALL /api/bots/*",
  "ALL /api/bots/*",
  // secrets/routes.ts: organization scope.
  "ALL /api/secrets/*",
  // api-keys/routes.ts: organization scope and session-only access.
  "ALL /api/api-keys/*",
  "ALL /api/api-keys/*",
  // provider-connections/routes.ts: organization scope only; provider gates are documented API behavior.
  "ALL /api/provider-connections/*",
  // integrations/routes.ts: organization scope.
  "ALL /api/integrations/*",
  // learning/routes.ts: knowledge-draft organization scope.
  "ALL /api/knowledge/drafts/*",
  // knowledge/routes.ts: organization scope.
  "ALL /api/knowledge/*",
  // wiki-gen/routes.ts: organization scope.
  "ALL /api/wiki/*",
  // memory/routes.ts: organization scope.
  "ALL /api/memory/*",
  // runs/command-catalog.ts: organization scope.
  "ALL /api/commands/*",
] as const;

function middlewareRouteCounts(): Map<string, number> {
  const counts = new Map<string, number>();
  for (const route of MIDDLEWARE_ROUTES) {
    counts.set(route, (counts.get(route) ?? 0) + 1);
  }
  return counts;
}

function markdownRoutes(markdown: string): Route[] {
  const routes: Route[] = [];
  for (const line of markdown.split("\n")) {
    if (!line.startsWith("|")) continue;
    const cells = line
      .split("|")
      .slice(1, -1)
      .map((cell) => cell.trim());
    const method = cells[0]?.toUpperCase();
    const path = cells[1]?.replaceAll("`", "");
    if (method && path?.startsWith("/") && TABLE_METHODS.has(method)) {
      routes.push(normalizeRoute(method, path));
    }
  }
  return routes;
}

// These are mounted infrastructure endpoints, not the product API reference.
// Keep every exclusion here with the reason it is outside the reference.
const SKIPPED_ROUTES = [
  {
    matches: (path: string) => path === "/api/health",
    reason: "Deployment probes own the health endpoint.",
  },
  {
    matches: (path: string) =>
      path === "/api/auth" || path.startsWith("/api/auth/"),
    reason: "Better Auth owns its handler surface.",
  },
  {
    matches: (path: string) => path.startsWith("/api/internal/"),
    reason: "Internal services authenticate these routes directly.",
  },
  {
    matches: (path: string) => path.startsWith("/api/slack/"),
    reason: "Slack owns this signed webhook surface.",
  },
  {
    matches: (path: string) => path === "/v2" || path.startsWith("/v2/"),
    reason: "Runners use the private image registry gateway.",
  },
] as const;

function skipped(path: string): boolean {
  return SKIPPED_ROUTES.some((entry) => entry.matches(path));
}

describe("API reference", () => {
  test("matches every mounted product route in both directions", async () => {
    const files = (await readdir(DOCS_DIR)).filter((file) =>
      file.endsWith(".mdx"),
    );
    const documented = new Set<string>();
    for (const file of files) {
      const markdown = await readFile(join(DOCS_DIR, file), "utf8");
      for (const route of markdownRoutes(markdown)) {
        if (skipped(route.path)) continue;
        const key = routeKey(route);
        documented.add(key);
      }
    }

    // Remove only source-inspected middleware registrations. Every other raw
    // entry is a route, including ALL catch-alls; ANY rows document ALL routes.
    const remainingMiddleware = middlewareRouteCounts();
    const mounted = new Set<string>();
    for (const { method, path } of appRoutes) {
      const rawKey = routeKey({ method, path });
      const remaining = remainingMiddleware.get(rawKey) ?? 0;
      if (remaining > 0) {
        remainingMiddleware.set(rawKey, remaining - 1);
        continue;
      }
      const route = normalizeRoute(method, path);
      if (!skipped(route.path)) mounted.add(routeKey(route));
    }
    const missingMiddlewareRoutes = [...remainingMiddleware]
      .filter(([, count]) => count > 0)
      .map(([route, count]) => `${route} (${count} missing)`)
      .sort();

    const documentedButNotMounted = [...documented]
      .filter((route) => !mounted.has(route))
      .sort();
    const mountedButNotDocumented = [...mounted]
      .filter((route) => !documented.has(route))
      .sort();

    expect({
      documentedButNotMounted,
      missingMiddlewareRoutes,
      mountedButNotDocumented,
    }).toEqual({
      documentedButNotMounted: [],
      missingMiddlewareRoutes: [],
      mountedButNotDocumented: [],
    });
  });
});
