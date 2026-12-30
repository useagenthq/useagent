import type { GatewayToolDescriptor } from "./operation-registry";
import { errorResult } from "./tool-results";

export const GATEWAY_META_TOOLS = [
  {
    name: "gateway_tools_search",
    description:
      "Search available gateway tools by capability or exact name.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Capability query (e.g. memory, automation, github) or exact tool name.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 20,
          description: "Max matches (default 8, max 20).",
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "gateway_tool_describe",
    description:
      "Return the full JSON schema for one gateway tool by exact name. Call before invoking a tool found via gateway_tools_search.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Exact tool name from gateway_tools_search." },
      },
      required: ["name"],
      additionalProperties: false,
    },
  },
  {
    name: "gateway_tool_call",
    description:
      "Invoke one available gateway tool discovered via gateway_tools_search and gateway_tool_describe.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Exact non-meta tool name from gateway_tools_search.",
        },
        arguments: {
          type: "object",
          description: "Arguments matching the schema from gateway_tool_describe.",
          additionalProperties: true,
        },
      },
      required: ["name"],
      additionalProperties: false,
    },
  },
] as const satisfies readonly GatewayToolDescriptor[];

const GATEWAY_META_TOOL_NAMES: ReadonlySet<string> = new Set(
  GATEWAY_META_TOOLS.map((tool) => tool.name),
);

export type GatewayToolDiscoveryMode = "direct" | "compact" | "hybrid";

export function isGatewayMetaToolName(name: string): boolean {
  return GATEWAY_META_TOOL_NAMES.has(name);
}

export function gatewayToolDiscoveryMode(
  env: Readonly<Record<string, string | undefined>> = process.env,
): GatewayToolDiscoveryMode {
  const value = env.GATEWAY_COMPACT_TOOLS?.trim().toLowerCase();
  if (value === "hybrid") return "hybrid";
  if (value === "1" || value === "true" || value === "yes" || value === "compact") {
    return "compact";
  }
  return "direct";
}

export function gatewayCompactToolListEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return gatewayToolDiscoveryMode(env) === "compact";
}

export function gatewayUnavailableToolFilteringEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const value = env.GATEWAY_FILTER_UNAVAILABLE_TOOLS?.trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes";
}

function compactText(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function boundedSearchLimit(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value)
    ? Math.min(20, Math.max(1, value))
    : 8;
}

function descriptorSearchText(tool: GatewayToolDescriptor): string {
  return `${tool.name} ${(tool.aliases ?? []).join(" ")} ${tool.description}`.toLowerCase();
}

function resolveAvailableTool(
  availableTools: readonly GatewayToolDescriptor[],
  name: string,
): GatewayToolDescriptor | null {
  return availableTools.find(
    (tool) => tool.name === name || tool.aliases?.includes(name),
  ) ?? null;
}

type GatewayToolInvoker = (
  name: string,
  args: Record<string, unknown>,
) => Promise<unknown>;

export async function executeGatewayMetaTool(
  name: string,
  args: Record<string, unknown>,
  availableTools: readonly GatewayToolDescriptor[],
  invoke?: GatewayToolInvoker,
): Promise<unknown | null> {
  if (name === "gateway_tools_search") {
    const query = compactText(args.query);
    if (!query) {
      return {
        content: [{ type: "text", text: "gateway_tools_search requires a non-empty `query`." }],
        isError: true,
      };
    }
    const terms = query.split(/\s+/).filter(Boolean);
    const matches = availableTools
      .filter((tool) => terms.every((term) => descriptorSearchText(tool).includes(term)))
      .slice(0, boundedSearchLimit(args.limit))
      .map((tool) => ({ name: tool.name, description: tool.description }));
    return {
      content: [
        {
          type: "text",
          text:
            matches.length === 0
              ? `No gateway tools matched "${query}".`
              : matches.map((tool) => `${tool.name}: ${tool.description}`).join("\n"),
        },
      ],
      structuredContent: { tools: matches },
    };
  }

  if (name === "gateway_tool_describe") {
    const toolName = typeof args.name === "string" ? args.name.trim() : "";
    const tool = resolveAvailableTool(availableTools, toolName);
    if (!tool) {
      return {
        content: [
          {
            type: "text",
            text: `No gateway tool named ${toolName || "(empty)"} is available to this run.`,
          },
        ],
        isError: true,
      };
    }
    return {
      content: [{ type: "text", text: JSON.stringify(tool, null, 2) }],
      structuredContent: { tool },
    };
  }

  if (name === "gateway_tool_call") {
    const toolName = typeof args.name === "string" ? args.name.trim() : "";
    if (!toolName) return errorResult("gateway_tool_call requires an exact `name`.");
    if (isGatewayMetaToolName(toolName)) {
      return errorResult("gateway_tool_call cannot invoke gateway meta-tools.");
    }
    const tool = resolveAvailableTool(availableTools, toolName);
    if (!tool || !invoke) {
      return errorResult(`Gateway tool ${toolName} is not available to this run.`);
    }
    const toolArguments = args.arguments ?? {};
    if (
      typeof toolArguments !== "object" ||
      toolArguments === null ||
      Array.isArray(toolArguments)
    ) {
      return errorResult("gateway_tool_call `arguments` must be an object.");
    }
    return invoke(tool.name, toolArguments as Record<string, unknown>);
  }

  return null;
}
