import { describe, expect, test } from "bun:test";
import { CHILD_SESSION_TOOLS, advertisedChildSessionTools } from "./child-session-tools";
import {
  advertisedGatewayToolDescriptor,
  advertisedGatewayToolDescriptors,
  baseGatewayToolDescriptors,
  executeRegisteredGatewayTool,
  GATEWAY_APPROVAL_REQUIRED_TOOL_NAMES,
  gatewayCompactToolListEnabled,
  gatewayMetaToolDescriptors,
  gatewayToolDiscoveryMode,
  gatewayToolListDescriptors,
  gatewayToolRequiresApproval,
  HYBRID_CORE_TOOL_NAMES,
  isRegisteredGatewayToolName,
  isGatewayMetaToolName,
} from "./operation-registry";
import { gatewayToolCatalogDescriptors } from "./operation-registry";
import { SLACK_TOOLS } from "./slack-tools";
import type { ToolTokenClaims } from "./token";

const ALL_OPTIONS = {
  childSessions: true,
  slack: true,
} as const;

const CLAIMS = {
  orgId: "org-test",
  userId: "user-test",
  threadId: "thread-test",
  runId: "run-test",
  scope: "run",
  exp: Date.now() + 60_000,
} as const satisfies ToolTokenClaims;

function structuredContent(result: unknown): Record<string, unknown> {
  if (!result || typeof result !== "object" || !("structuredContent" in result)) {
    throw new Error(`Expected structuredContent in result: ${JSON.stringify(result)}`);
  }
  const content = (result as { structuredContent: unknown }).structuredContent;
  if (!content || typeof content !== "object") {
    throw new Error(`Expected structuredContent object in result: ${JSON.stringify(result)}`);
  }
  return content as Record<string, unknown>;
}

function resultTools(result: unknown): readonly unknown[] {
  const tools = structuredContent(result).tools;
  if (!Array.isArray(tools)) {
    throw new Error(`Expected structuredContent.tools array in result: ${JSON.stringify(result)}`);
  }
  return tools as readonly unknown[];
}

describe("gateway operation registry", () => {
  test("keeps the always-available catalog unique and well described", () => {
    const tools = baseGatewayToolDescriptors();
    const names = tools.map((tool) => tool.name);

    expect(new Set(names).size).toBe(names.length);
    expect(
      tools.every(
        (tool) =>
          tool.name.length > 0 &&
          tool.description.length > 0 &&
          typeof tool.inputSchema === "object",
      ),
    ).toBe(true);
  });

  test("keeps names unique across always-on and conditional families", () => {
    const names = advertisedGatewayToolDescriptors(ALL_OPTIONS).map((tool) => tool.name);

    expect(new Set(names).size).toBe(names.length);
  });

  test("exposes exact registered names without granting prefix lookalikes", () => {
    expect(isRegisteredGatewayToolName("gcs_list_buckets")).toBe(true);
    expect(isRegisteredGatewayToolName("gateway_tools_search")).toBe(true);
    expect(isRegisteredGatewayToolName("resource_catalog_search")).toBe(true);
    expect(isRegisteredGatewayToolName("run_resource_bindings")).toBe(true);
    expect(isRegisteredGatewayToolName("resource_catalog_search_all")).toBe(false);
    expect(isRegisteredGatewayToolName("gcs_delete_bucket")).toBe(false);
    expect(isRegisteredGatewayToolName("computer_future")).toBe(false);
    expect(isRegisteredGatewayToolName("record_start")).toBe(true);
    expect(isRegisteredGatewayToolName("record_stop")).toBe(true);
  });

  test("resolves declared aliases to their authoritative descriptors", () => {
    expect(advertisedGatewayToolDescriptor("record_start")).toMatchObject({
      name: "desktop_recording_start",
      aliases: ["record_start"],
    });
    expect(advertisedGatewayToolDescriptor("record_stop")).toMatchObject({
      name: "desktop_recording_stop",
      aliases: ["record_stop"],
    });
  });

  test("advertises conditional capabilities only when their trusted context is present", () => {
    const baseNames = new Set(
      advertisedGatewayToolDescriptors({
        childSessions: false,
        slack: false,
      }).map((tool) => tool.name),
    );
    const enabledNames = new Set(
      advertisedGatewayToolDescriptors({
        childSessions: true,
        slack: true,
      }).map((tool) => tool.name),
    );

    for (const tool of SLACK_TOOLS) {
      expect(baseNames.has(tool.name)).toBe(false);
      expect(enabledNames.has(tool.name)).toBe(true);
    }
    for (const tool of advertisedChildSessionTools()) {
      expect(baseNames.has(tool.name)).toBe(false);
      expect(enabledNames.has(tool.name)).toBe(true);
    }
  });

  test("keeps compact and hybrid tool discovery opt-in", () => {
    expect(gatewayToolDiscoveryMode({ GATEWAY_COMPACT_TOOLS: undefined })).toBe("direct");
    expect(gatewayToolDiscoveryMode({ GATEWAY_COMPACT_TOOLS: "0" })).toBe("direct");
    expect(gatewayToolDiscoveryMode({ GATEWAY_COMPACT_TOOLS: "true" })).toBe("compact");
    expect(gatewayToolDiscoveryMode({ GATEWAY_COMPACT_TOOLS: " yes " })).toBe("compact");
    expect(gatewayToolDiscoveryMode({ GATEWAY_COMPACT_TOOLS: "compact" })).toBe("compact");
    expect(gatewayToolDiscoveryMode({ GATEWAY_COMPACT_TOOLS: " hybrid " })).toBe("hybrid");

    expect(gatewayCompactToolListEnabled({ GATEWAY_COMPACT_TOOLS: undefined })).toBe(false);
    expect(gatewayCompactToolListEnabled({ GATEWAY_COMPACT_TOOLS: "0" })).toBe(false);
    expect(gatewayCompactToolListEnabled({ GATEWAY_COMPACT_TOOLS: "true" })).toBe(true);
    expect(gatewayCompactToolListEnabled({ GATEWAY_COMPACT_TOOLS: " yes " })).toBe(true);
    expect(gatewayCompactToolListEnabled({ GATEWAY_COMPACT_TOOLS: "compact" })).toBe(true);
    expect(gatewayCompactToolListEnabled({ GATEWAY_COMPACT_TOOLS: "hybrid" })).toBe(false);
  });

  test("filters optional tool families when capability flags are false and defaults to true", () => {
    const allNames = new Set(advertisedGatewayToolDescriptors(ALL_OPTIONS).map((tool) => tool.name));
    const noMemory = new Set(
      advertisedGatewayToolDescriptors({ ...ALL_OPTIONS, memory: false }).map((tool) => tool.name),
    );
    const noGcs = new Set(
      advertisedGatewayToolDescriptors({ ...ALL_OPTIONS, gcs: false }).map((tool) => tool.name),
    );
    const noGithub = new Set(
      advertisedGatewayToolDescriptors({ ...ALL_OPTIONS, github: false }).map((tool) => tool.name),
    );
    const noDesktop = new Set(
      advertisedGatewayToolDescriptors({ ...ALL_OPTIONS, desktop: false }).map((tool) => tool.name),
    );

    for (const name of ["memory_search", "memory_read", "memory_remember", "memory_correct", "memory_forget"]) {
      expect(allNames.has(name)).toBe(true);
      expect(noMemory.has(name)).toBe(false);
    }
    expect(allNames.has("gcs_list_buckets")).toBe(true);
    expect(noGcs.has("gcs_list_buckets")).toBe(false);

    for (const name of [
      "github_list_prs",
      "github_pr_detail",
      "github_list_issues",
      "github_changeset_prepare",
      "github_pull_request_publish",
      "github_publication_status",
    ]) {
      expect(allNames.has(name)).toBe(true);
      expect(noGithub.has(name)).toBe(false);
    }
    // Repository discovery/clone stays distinct from the 6-tool github family.
    expect(noGithub.has("github_repositories")).toBe(true);
    expect(noGithub.has("github_clone_repository")).toBe(true);

    for (const name of [
      "computer_screenshot",
      "computer_sequence",
      "desktop_recording_start",
      "desktop_recording_stop",
    ]) {
      expect(allNames.has(name)).toBe(true);
      expect(noDesktop.has(name)).toBe(false);
    }
  });

  test("hybrid discovery exposes only available core tools plus meta tools in stable order", async () => {
    const hybridAll = gatewayToolListDescriptors(ALL_OPTIONS, {
      GATEWAY_COMPACT_TOOLS: "hybrid",
    });
    const hybridAllAgain = gatewayToolListDescriptors(ALL_OPTIONS, {
      GATEWAY_COMPACT_TOOLS: "hybrid",
    });
    expect(hybridAll).toEqual(hybridAllAgain);

    const names = hybridAll.map((tool) => tool.name);
    for (const core of HYBRID_CORE_TOOL_NAMES) {
      expect(names).toContain(core);
    }
    for (const meta of gatewayMetaToolDescriptors().map((tool) => tool.name)) {
      expect(names).toContain(meta);
    }
    expect(names).not.toContain("workpiece_create");
    expect(names).not.toContain("automation_create");
    expect(names).not.toContain("github_list_prs");
    expect(names).not.toContain("gcs_list_buckets");
    expect(names).not.toContain("slack_upload");

    // Unavailable families never leak into hybrid core tools or meta discovery.
    const filteredOptions = {
      childSessions: false,
      slack: false,
      memory: false,
      gcs: false,
      github: false,
      desktop: false,
    } as const;
    const filteredHybridNames = gatewayToolListDescriptors(filteredOptions, {
      GATEWAY_COMPACT_TOOLS: "hybrid",
    }).map((tool) => tool.name);
    expect(filteredHybridNames).not.toContain("memory_search");
    expect(filteredHybridNames).not.toContain("memory_remember");
    expect(filteredHybridNames).not.toContain("computer_screenshot");
    expect(filteredHybridNames).not.toContain("computer_sequence");
    expect(filteredHybridNames).toContain("context_search");
    expect(filteredHybridNames).toContain("gateway_tools_search");

    const filteredDescribe = await executeRegisteredGatewayTool(
      CLAIMS,
      "gateway_tool_describe",
      { name: "memory_search" },
      filteredOptions,
    );
    expect(filteredDescribe.matched).toBe(true);
    if (!filteredDescribe.matched) throw new Error("expected matched meta tool");
    expect(filteredDescribe.result).toMatchObject({ isError: true });

    const allowedSearch = await executeRegisteredGatewayTool(
      CLAIMS,
      "gateway_tools_search",
      { query: "automation schema" },
      filteredOptions,
    );
    expect(allowedSearch.matched).toBe(true);
    if (!allowedSearch.matched) throw new Error("expected matched meta tool");
    expect(resultTools(allowedSearch.result)).toContainEqual(
      expect.objectContaining({ name: "automation_schema" }),
    );
  });

  test("non-workpiece gateway tool catalog stays under the serialized size ceiling", () => {
    const workpieceNames = new Set([
      "workpiece_create",
      "workpiece_update",
      "workpiece_propose_edit",
    ]);
    const nonWorkpiece = advertisedGatewayToolDescriptors({
      childSessions: true,
      slack: true,
      productChildThreads: true,
      bots: true,
    }).filter((tool) => !workpieceNames.has(tool.name));
    const serializedChars = JSON.stringify(nonWorkpiece).length;
    expect(serializedChars).toBeLessThanOrEqual(35_000);
  });

  test("compact catalog exposes only gateway search and describe tools", () => {
    const defaultNames = gatewayToolListDescriptors(ALL_OPTIONS, {}).map((tool) => tool.name);
    const compactNames = gatewayToolListDescriptors(ALL_OPTIONS, {
      GATEWAY_COMPACT_TOOLS: "1",
    }).map((tool) => tool.name);
    const metaNames = gatewayMetaToolDescriptors().map((tool) => tool.name);

    expect(defaultNames).toContain("knowledge_search");
    expect(defaultNames).toContain("context_search");
    expect(defaultNames).toContain("context_read");
    expect(defaultNames).toContain("automation_create");
    expect(defaultNames).toContain("workpiece_create");
    expect(defaultNames).toContain("resource_catalog_search");
    expect(defaultNames).toContain("run_resource_bindings");
    expect(defaultNames).not.toContain("gateway_tools_search");
    expect(compactNames).toEqual(metaNames);
    expect(compactNames.every(isGatewayMetaToolName)).toBe(true);
  });

  test("pins the unified context index tools as always-on base tools", () => {
    const baseNames = baseGatewayToolDescriptors().map((tool) => tool.name);
    // The context family is a BASE family (advertised without any conditional
    // context), mirroring knowledge_search/skills_list. These two names are a
    // deliberate release surface - adding/removing one updates this pin.
    expect(baseNames).toContain("context_search");
    expect(baseNames).toContain("context_read");
    // Neither is approval-gated: unified search + read are read-only.
    expect(gatewayToolRequiresApproval("context_search")).toBe(false);
    expect(gatewayToolRequiresApproval("context_read")).toBe(false);
  });

  test("preserves semantic discovery while marking exact sensitive operations", () => {
    const descriptors = advertisedGatewayToolDescriptors(ALL_OPTIONS);
    const update = descriptors.find((tool) => tool.name === "automation_update");
    const list = descriptors.find((tool) => tool.name === "automation_list");
    const publish = descriptors.find((tool) => tool.name === "knowledge_draft_publish");
    const integrationExecute = descriptors.find(
      (tool) => tool.name === "integration_action_execute",
    );
    if (!update || !list || !publish || !integrationExecute) {
      throw new Error("expected sensitive descriptors");
    }
    const updateSchema = update.inputSchema as {
      readonly properties?: Readonly<Record<string, unknown>>;
      readonly required?: readonly string[];
    };
    const listSchema = list.inputSchema as {
      readonly properties?: Readonly<Record<string, unknown>>;
      readonly required?: readonly string[];
    };
    const publishSchema = publish.inputSchema as {
      readonly properties?: Readonly<Record<string, unknown>>;
      readonly required?: readonly string[];
    };
    const integrationSchema = integrationExecute.inputSchema as {
      readonly properties?: Readonly<Record<string, unknown>>;
      readonly required?: readonly string[];
    };

    expect(gatewayToolRequiresApproval("automation_update")).toBe(true);
    expect(gatewayToolRequiresApproval("automation_run_now")).toBe(true);
    expect(gatewayToolRequiresApproval("automation_delete")).toBe(true);
    expect(gatewayToolRequiresApproval("knowledge_draft_publish")).toBe(true);
    expect(gatewayToolRequiresApproval("knowledge_draft_archive")).toBe(true);
    expect(gatewayToolRequiresApproval("automation_list")).toBe(false);
    expect(gatewayToolRequiresApproval("made_up_delete_task")).toBe(false);
    expect(updateSchema.required).toContain("approvalCapability");
    expect(updateSchema.properties).toHaveProperty("approvalCapability");
    expect(updateSchema.properties).not.toHaveProperty("confirmEnable");
    expect(listSchema.properties).not.toHaveProperty("approvalCapability");
    expect(publishSchema.required).toContain("approvalCapability");
    expect(publishSchema.properties).not.toHaveProperty("confirmPublish");
    expect(publishSchema.properties).not.toHaveProperty("confirmationToken");
    expect(integrationSchema.required).toContain("approvalCapability");
    expect(integrationSchema.properties).toHaveProperty("approvalCapability");
  });

  test("pins the approval-gated operation set and the mid-run approval lane", () => {
    // The registry is the single source of which tools need approval. This set
    // is a deliberate release decision - extending it (e.g. GitHub write tools)
    // must update this pin consciously.
    expect([...GATEWAY_APPROVAL_REQUIRED_TOOL_NAMES].toSorted()).toEqual([
      "automation_delete",
      "automation_run_now",
      "automation_update",
      "github_pull_request_publish",
      "integration_action_execute",
      "knowledge_draft_archive",
      "knowledge_draft_publish",
    ]);

    // The approval lane itself is advertised and never approval-gated:
    // requesting or polling an approval must not require one.
    const names = advertisedGatewayToolDescriptors(ALL_OPTIONS).map((tool) => tool.name);
    expect(names).toContain("approval_request");
    expect(names).toContain("approval_poll");
    expect(gatewayToolRequiresApproval("approval_request")).toBe(false);
    expect(gatewayToolRequiresApproval("approval_poll")).toBe(false);

    // approval_request validates gated-argument completeness against the exact
    // registered descriptor.
    expect(advertisedGatewayToolDescriptor("automation_delete")?.name).toBe(
      "automation_delete",
    );
    expect(advertisedGatewayToolDescriptor("made_up_tool")).toBeNull();
  });

  test("meta tools search and describe the live gateway catalog", async () => {
    const search = await executeRegisteredGatewayTool(
      CLAIMS,
      "gateway_tools_search",
      { query: "automation create" },
      ALL_OPTIONS,
    );
    expect(search.matched).toBe(true);
    if (!search.matched) throw new Error("gateway_tools_search was not registered");
    expect(resultTools(search.result)).toContainEqual(
      expect.objectContaining({ name: "automation_create" }),
    );

    const describe = await executeRegisteredGatewayTool(
      CLAIMS,
      "gateway_tool_describe",
      { name: "automation_create" },
      ALL_OPTIONS,
    );
    expect(describe.matched).toBe(true);
    if (!describe.matched) throw new Error("gateway_tool_describe was not registered");
    const tool = structuredContent(describe.result).tool;
    if (!tool || typeof tool !== "object") {
      throw new Error(`Expected described tool object: ${JSON.stringify(describe.result)}`);
    }
    const descriptor = tool as {
      readonly name?: unknown;
      readonly inputSchema?: { readonly type?: unknown; readonly required?: unknown };
    };
    expect(descriptor.name).toBe("automation_create");
    expect(descriptor.inputSchema?.type).toBe("object");
    expect(descriptor.inputSchema?.required).toEqual(["name", "cron", "prompt"]);
  });

  test("compact discovery finds the provider-neutral resource contracts", async () => {
    const search = await executeRegisteredGatewayTool(
      CLAIMS,
      "gateway_tools_search",
      { query: "connected inventory repository" },
      ALL_OPTIONS,
    );
    expect(search.matched).toBe(true);
    if (!search.matched) throw new Error("gateway_tools_search was not registered");
    expect(resultTools(search.result)).toContainEqual(
      expect.objectContaining({ name: "resource_catalog_search" }),
    );

    const describe = await executeRegisteredGatewayTool(
      CLAIMS,
      "gateway_tool_describe",
      { name: "run_resource_bindings" },
      ALL_OPTIONS,
    );
    expect(describe.matched).toBe(true);
    if (!describe.matched) throw new Error("gateway_tool_describe was not registered");
    expect(structuredContent(describe.result).tool).toEqual(
      expect.objectContaining({ name: "run_resource_bindings" }),
    );
  });
});

describe("registry parity", () => {
  test("every advertised tool resolves to an executor and a descriptor", () => {
    // The bots surface is flag-gated; advertise it here so the handoff tool is in the set.
    const previous = process.env.BOTS;
    process.env.BOTS = "1";
    let advertised: ReturnType<typeof advertisedGatewayToolDescriptors>;
    try {
      advertised = advertisedGatewayToolDescriptors({ childSessions: true, slack: true, productChildThreads: true, orgId: "org-parity" });
    } finally {
      if (previous === undefined) delete process.env.BOTS;
      else process.env.BOTS = previous;
    }
    expect(advertised.length).toBeGreaterThan(0);
    const unresolvable = advertised.filter((tool) => !isRegisteredGatewayToolName(tool.name) || !advertisedGatewayToolDescriptor(tool.name));
    expect(unresolvable.map((tool) => tool.name)).toEqual([]);
    expect(advertised.some((tool) => tool.name === "bot_handoff")).toBe(true);
  });

  test("child-session catalog entries, the bot handoff included, carry the child_session condition", () => {
    const entries = gatewayToolCatalogDescriptors().filter((entry) => entry.category === "child_sessions");
    expect(entries.map((entry) => entry.descriptor.name)).toContain("bot_handoff");
    expect(entries.every((entry) => entry.condition === "child_session")).toBe(true);
  });
});
