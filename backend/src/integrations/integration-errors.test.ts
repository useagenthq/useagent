import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import type { AppEnv } from "../http";
import type { DelegatedConnectionBackend } from "./backend";
import {
  createOomolProjectConnectorBackend,
  oomolExternalUserId,
} from "./oomol-project-connector";
import { createOpenConnectorBackend } from "./open-connector";
import { integrationErrorResponse } from "./errors";
import { createIntegrationService, IntegrationServiceError } from "./service";

async function expectServiceError(
  operation: Promise<unknown>,
  expected: { readonly status: number; readonly code: string; readonly message: string },
): Promise<void> {
  try {
    await operation;
    throw new Error("expected operation to reject");
  } catch (error) {
    expect(error).toBeInstanceOf(IntegrationServiceError);
    expect(error).toMatchObject({
      name: "IntegrationServiceError",
      status: expected.status,
      code: expected.code,
      message: expected.message,
    });
  }
}

function stubBackend(input: {
  readonly supportedProviders: readonly string[];
  readonly connectableProviders: readonly string[];
}): DelegatedConnectionBackend {
  return {
    kind: "delegated",
    runtimeBindingId: "test:backend",
    disconnectSupported: true,
    supports: (provider) => input.supportedProviders.includes(provider),
    async listConnectableProviders() {
      return input.connectableProviders;
    },
    async startConnect() {
      throw new Error("startConnect must not be called");
    },
    async completeConnect() {
      throw new Error("completeConnect must not be called");
    },
    async disconnect() {
      throw new Error("disconnect must not be called");
    },
    async listActions() {
      return [];
    },
    async executeAction() {
      throw new Error("executeAction must not be called");
    },
  };
}

describe("integration error responses", () => {
  test("maps a typed pending error by its status and code", async () => {
    const app = new Hono<AppEnv>();
    app.get("/", (c) => integrationErrorResponse(
      c,
      new IntegrationServiceError(
        409,
        "integration_authorization_pending",
        "integration authorization is not complete",
      ),
    ));

    const response = await app.request("http://localhost/");
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: "integration authorization is not complete",
      code: "integration_authorization_pending",
    });
  });

  test("answers an untyped error as a 400 without a code", async () => {
    const app = new Hono<AppEnv>();
    app.get("/", (c) => integrationErrorResponse(
      c,
      new Error("unexpected delegated backend failure"),
    ));

    const response = await app.request("http://localhost/");
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "unexpected delegated backend failure" });
  });
});

describe("integration connect service errors", () => {
  test("rejects a provider with no supporting backend", async () => {
    const service = createIntegrationService({ managedBackends: [], delegatedBackends: [] });

    await expectServiceError(service.startConnect({
      orgId: "org-1",
      userId: "user-1",
      provider: "linear",
      returnTo: "/settings#integrations",
      owner: { type: "user", userId: "user-1" },
    }), {
      status: 409,
      code: "provider_not_connectable",
      message: "integration provider is not connectable",
    });
  });

  test("uses the catalog display name when provider sign-in is not configured", async () => {
    const service = createIntegrationService({
      managedBackends: [],
      delegatedBackends: [stubBackend({
        supportedProviders: ["linear"],
        connectableProviders: [],
      })],
    });

    await expectServiceError(service.startConnect({
      orgId: "org-1",
      userId: "user-1",
      provider: "linear",
      returnTo: "/settings#integrations",
      owner: { type: "user", userId: "user-1" },
    }), {
      status: 503,
      code: "provider_oauth_not_configured",
      message: "Linear sign-in is not set up on this server. Ask the person who runs this server to set it up.",
    });
  });

  test("uses the provider id when an unknown provider has no catalog display name", async () => {
    const service = createIntegrationService({
      managedBackends: [],
      delegatedBackends: [stubBackend({
        supportedProviders: ["custom_provider"],
        connectableProviders: [],
      })],
    });

    await expectServiceError(service.startConnect({
      orgId: "org-1",
      userId: "user-1",
      provider: "custom_provider",
      returnTo: "/settings#integrations",
      owner: { type: "user", userId: "user-1" },
    }), {
      status: 503,
      code: "provider_oauth_not_configured",
      message: "custom_provider sign-in is not set up on this server. Ask the person who runs this server to set it up.",
    });
  });
});

describe("OpenConnector service errors", () => {
  test("types an upstream 404 without changing its message", async () => {
    const backend = createOpenConnectorBackend({
      origin: "https://connect.example.com",
      adminToken: "admin-secret",
      runtimeToken: "runtime-secret",
    }, (async () => Response.json(
      { message: "Connection not found" },
      { status: 404 },
    )) as unknown as typeof fetch);

    await expectServiceError(backend.listConnectableProviders(), {
      status: 404,
      code: "integration_upstream_not_found",
      message: "OpenConnector request failed: Connection not found",
    });
  });

  test("keeps other upstream failures as plain errors with the same message", async () => {
    const backend = createOpenConnectorBackend({
      origin: "https://connect.example.com",
      adminToken: "admin-secret",
      runtimeToken: "runtime-secret",
    }, (async () => Response.json(
      { message: "temporarily unavailable" },
      { status: 503 },
    )) as unknown as typeof fetch);

    const failure = await backend.listConnectableProviders().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(IntegrationServiceError);
    expect((failure as Error).message).toBe("OpenConnector request failed: temporarily unavailable");
  });

  test("types an incomplete authorization as pending", async () => {
    const backend = createOpenConnectorBackend({
      origin: "https://connect.example.com",
      adminToken: "admin-secret",
      runtimeToken: "runtime-secret",
    }, (async () => Response.json([])) as unknown as typeof fetch);

    await expectServiceError(backend.completeConnect({
      orgId: "org-1",
      userId: "user-1",
      provider: "linear",
      backendSessionRef: "connection-1",
    }), {
      status: 409,
      code: "integration_authorization_pending",
      message: "integration authorization is not complete",
    });
  });
});

describe("OOMOL ProjectConnector service errors", () => {
  function backendWithStatus(status: "initiated" | "failed") {
    const externalUserId = oomolExternalUserId({ orgId: "org-1", userId: "user-1" });
    return createOomolProjectConnectorBackend({
      origin: "https://connector.oomol.com/v1",
      projectId: "project-1",
      projectApiKey: "oo_proj_secret",
      returnUri: "https://useagent.example/api/integrations/oomol/callback",
    }, (async () => Response.json({
      success: true,
      data: {
        id: "request-1",
        status,
        projectId: "project-1",
        externalUserId,
        service: "linear",
      },
    })) as unknown as typeof fetch);
  }

  const completeInput = {
    orgId: "org-1",
    userId: "user-1",
    provider: "linear",
    backendSessionRef: "request-1",
  } as const;

  test("types an initiated authorization as pending", async () => {
    await expectServiceError(backendWithStatus("initiated").completeConnect(completeInput), {
      status: 409,
      code: "integration_authorization_pending",
      message: "integration authorization is not complete",
    });
  });

  test("keeps a failed authorization as a plain error", async () => {
    try {
      await backendWithStatus("failed").completeConnect(completeInput);
      throw new Error("expected completeConnect to reject");
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(IntegrationServiceError);
      expect(error).toMatchObject({
        name: "Error",
        message: "integration authorization failed or expired",
      });
    }
  });
});
