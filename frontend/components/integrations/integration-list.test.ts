import { describe, expect, test } from "bun:test";
import {
  type IntegrationListSummary,
  integrationCountLabel,
  integrationListState,
  sharedUnavailableReasonGroups,
  sortIntegrationsByState,
  unavailableReasonNotice,
} from "./integration-list";

function summary(
  provider: string,
  overrides: Partial<IntegrationListSummary> = {},
): IntegrationListSummary {
  return {
    provider,
    managed: false,
    configured: true,
    status: "unavailable",
    degradationReason: null,
    connection: null,
    ...overrides,
  };
}

describe("integration list presentation", () => {
  test("classifies every list state through the row availability rules", () => {
    expect(
      integrationListState(summary("managed-connected", { managed: true, status: "connected" })),
    ).toBe("connected");
    expect(
      integrationListState(
        summary("managed-unavailable", {
          managed: true,
          connection: { status: "connected" },
        }),
      ),
    ).toBe("unavailable");
    expect(
      integrationListState(
        summary("missing-runtime", {
          configured: false,
          connection: { status: "connected" },
        }),
      ),
    ).toBe("unavailable");
    expect(
      integrationListState(summary("connected", { connection: { status: "connected" } })),
    ).toBe("connected");
    expect(
      integrationListState(summary("reauth", { connection: { status: "reauth_required" } })),
    ).toBe("needs_attention");
    expect(
      integrationListState(summary("unhealthy", { connection: { status: "unhealthy" } })),
    ).toBe("needs_attention");
    expect(integrationListState(summary("ready"))).toBe("ready");
    expect(integrationListState(summary("managed", { managed: true }))).toBe("unavailable");
    expect(integrationListState(summary("missing", { configured: false }))).toBe("unavailable");
  });

  test("sorts connected, needs-attention, ready, and unavailable groups in row-chip order", () => {
    const sorted = sortIntegrationsByState([
      summary("unavailable-one", { configured: false }),
      summary("ready-one"),
      summary("reauth", { connection: { status: "reauth_required" } }),
      summary("connected-one", { connection: { status: "connected" } }),
      summary("unhealthy", { connection: { status: "unhealthy" } }),
      summary("ready-two"),
      summary("unavailable-two", { managed: true }),
      summary("connected-two", { managed: true, status: "connected" }),
    ]);

    expect(sorted.map(({ provider }) => provider)).toEqual([
      "connected-one",
      "connected-two",
      "reauth",
      "unhealthy",
      "ready-one",
      "ready-two",
      "unavailable-one",
      "unavailable-two",
    ]);
  });

  test("shares only repeated unavailable reasons", () => {
    const groups = sharedUnavailableReasonGroups([
      summary("one", {
        configured: false,
        degradationReason: "Connector is not configured on this server.",
      }),
      summary("two", {
        configured: false,
        degradationReason: "Connector is not configured on this server.",
      }),
      summary("specific", { degradationReason: "Reconnect to restore access." }),
      summary("blank", { configured: false }),
    ]);

    expect(
      groups.map(({ reason, integrations }) => ({
        reason,
        providers: integrations.map(({ provider }) => provider),
      })),
    ).toEqual([
      {
        reason: "Connector is not configured on this server.",
        providers: ["one", "two"],
      },
    ]);
  });

  test("keeps one unavailable reason on its row", () => {
    expect(
      sharedUnavailableReasonGroups([
        summary("one", {
          configured: false,
          degradationReason: "Connector is not configured on this server.",
        }),
      ]).length,
    ).toBe(0);
  });

  test("does not group persisted warnings even when unavailable rows repeat them", () => {
    expect(
      sharedUnavailableReasonGroups([
        summary("one", {
          configured: false,
          degradationReason: "Reconnect to restore access.",
          connection: { status: "reauth_required" },
        }),
        summary("two", {
          configured: false,
          degradationReason: "Reconnect to restore access.",
          connection: { status: "reauth_required" },
        }),
      ]).length,
    ).toBe(0);
  });

  test("groups only catalog rows when a ready row has the same reason text", () => {
    const ready = summary("ready", {
      degradationReason: "Connector is not configured on this server.",
    });
    const groups = sharedUnavailableReasonGroups([
      summary("one", {
        configured: false,
        degradationReason: "Connector is not configured on this server.",
      }),
      ready,
      summary("two", {
        configured: false,
        degradationReason: "Connector is not configured on this server.",
      }),
    ]);

    expect(groups[0]?.integrations.map(({ provider }) => provider)).toEqual(["one", "two"]);
    expect(groups[0]?.integrations.includes(ready)).toBe(false);
  });

  test("uses plain app copy for the known server reason and preserves other reasons", () => {
    expect(unavailableReasonNotice("Connector is not configured on this server.")).toBe(
      "Apps marked Unavailable are not set up on this server yet.",
    );
    expect(unavailableReasonNotice("This app is disabled for the organization.")).toBe(
      "This app is disabled for the organization.",
    );
  });

  test("formats filtered app and connected counts with singular and plural nouns", () => {
    expect(integrationCountLabel([summary("one")])).toBe("1 app, 0 connected");
    expect(
      integrationCountLabel([
        summary("one", { connection: { status: "connected" } }),
        summary("two", { configured: false }),
      ]),
    ).toBe("2 apps, 1 connected");
  });
});
