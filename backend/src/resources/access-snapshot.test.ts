import { describe, expect, test } from "bun:test";
import type { ResourceCatalogService } from "./catalog-service";
import {
  buildResourceAccessSnapshot,
  formatResourceAccessContext,
  projectRunResourceBindings,
} from "./access-snapshot";
import type { RunResource } from "./types";

const boundRepository: RunResource = {
  provider: "github",
  kind: "code.repository",
  locator: { type: "github.repository", repository: "acme/bound", revision: "main" },
  capabilities: ["content.read", "code.checkout"],
  provenance: [{ source: "explicit", channel: "web", raw: "acme/bound", start: null, end: null }],
};

describe("resource access snapshot", () => {
  test("keeps connected inventory separate from run authorization", async () => {
    const catalog: ResourceCatalogService = {
      providerIds: () => ["github"],
      async search(scope) {
        expect(scope).toEqual({ orgId: "org-a", userId: "user-a" });
        return {
          status: "available",
          items: [{
            catalogRef: "rc_inventory",
            provider: "github",
            kind: "code.repository",
            name: "acme/visible",
            locator: { type: "github.repository", repository: "acme/visible" },
            metadata: {},
          }],
          nextCursor: "next",
          complete: false,
        };
      },
    };

    const snapshot = await buildResourceAccessSnapshot({
      orgId: "org-a",
      userId: "user-a",
      runId: "run-a",
      resources: [boundRepository],
      repos: [],
    }, catalog);

    expect(snapshot.inventory).toEqual([{
      provider: "github",
      status: "available",
      sampleNames: ["acme/visible"],
      sampleCount: 1,
      hasMore: true,
    }]);
    expect(snapshot.runBindings).toEqual([
      expect.objectContaining({
        provider: "github",
        locator: expect.objectContaining({ repository: "acme/bound" }),
      }),
    ]);
    expect(formatResourceAccessContext(snapshot)).toContain('"sandboxFilesystemAuthoritative":false');
  });

  test("reports catalog failures as unavailable instead of confirmed empty", async () => {
    const catalog: ResourceCatalogService = {
      providerIds: () => ["github"],
      async search() {
        throw new Error("provider down");
      },
    };

    const snapshot = await buildResourceAccessSnapshot({
      orgId: "org-a",
      userId: "user-a",
      runId: "run-a",
      resources: [],
      repos: [],
    }, catalog);

    expect(snapshot.inventory).toEqual([{
      provider: "github",
      status: "unavailable",
      sampleNames: [],
      sampleCount: 0,
      hasMore: false,
    }]);
  });

  test("omits ephemeral bindingId in prompt context so identical runs serialize identically while projectRunResourceBindings keeps it", async () => {
    const makeCatalog = (sampleName: string, status: "available" | "empty" = "available"): ResourceCatalogService => ({
      providerIds: () => ["github"],
      async search() {
        return {
          status,
          items: status === "empty"
            ? []
            : [{
                catalogRef: "rc_inventory",
                provider: "github",
                kind: "code.repository",
                name: sampleName,
                locator: { type: "github.repository", repository: sampleName },
                metadata: {},
              }],
          nextCursor: null,
          complete: true,
        };
      },
    });

    const bindingsA = projectRunResourceBindings({
      runId: "run-a",
      resources: [boundRepository],
      repos: [],
    });
    const bindingsB = projectRunResourceBindings({
      runId: "run-b",
      resources: [boundRepository],
      repos: [],
    });
    expect(typeof bindingsA[0]?.bindingId).toBe("string");
    expect(typeof bindingsB[0]?.bindingId).toBe("string");
    expect(bindingsA[0]?.bindingId).not.toBe(bindingsB[0]?.bindingId);

    const runA = formatResourceAccessContext(await buildResourceAccessSnapshot({
      orgId: "org-a",
      userId: "user-a",
      runId: "run-a",
      resources: [boundRepository],
      repos: [],
    }, makeCatalog("acme/visible")));
    const runB = formatResourceAccessContext(await buildResourceAccessSnapshot({
      orgId: "org-a",
      userId: "user-a",
      runId: "run-b",
      resources: [boundRepository],
      repos: [],
    }, makeCatalog("acme/visible")));
    const changedInventory = formatResourceAccessContext(await buildResourceAccessSnapshot({
      orgId: "org-a",
      userId: "user-a",
      runId: "run-b",
      resources: [boundRepository],
      repos: [],
    }, makeCatalog("acme/other")));
    const emptyInventory = formatResourceAccessContext(await buildResourceAccessSnapshot({
      orgId: "org-a",
      userId: "user-a",
      runId: "run-b",
      resources: [boundRepository],
      repos: [],
    }, makeCatalog("acme/visible", "empty")));
    const changedBinding = formatResourceAccessContext(await buildResourceAccessSnapshot({
      orgId: "org-a",
      userId: "user-a",
      runId: "run-b",
      resources: [{ ...boundRepository, capabilities: ["content.read"] }],
      repos: [],
    }, makeCatalog("acme/visible")));

    expect(runA).toBe(runB);
    expect(runA).toStartWith("<resource_access_snapshot>\n");
    expect(runA).toEndWith("\n</resource_access_snapshot>\n\n");
    expect(runA).not.toContain("bindingId");
    expect(runA).toContain('"repository":"acme/bound"');
    expect(runA).not.toBe(changedInventory);
    expect(runA).not.toBe(emptyInventory);
    expect(runA).not.toBe(changedBinding);
  });
});
