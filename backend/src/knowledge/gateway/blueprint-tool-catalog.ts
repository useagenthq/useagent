export const BLUEPRINT_DEFAULT_LIMIT = 10;
export const BLUEPRINT_MAX_LIMIT = 25;

export const BLUEPRINT_TOOLS = [
  {
    name: "blueprint_list",
    description: "List org environment blueprints (reference plans; read-only).",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: BLUEPRINT_MAX_LIMIT },
      },
      additionalProperties: false,
    },
  },
  {
    name: "blueprint_get",
    description: "Read one immutable blueprint revision from blueprint_list.",
    inputSchema: {
      type: "object",
      properties: {
        blueprintId: { type: "string" },
        version: { type: "integer", minimum: 1 },
      },
      required: ["blueprintId"],
      additionalProperties: false,
    },
  },
  {
    name: "blueprint_validate",
    description: "Validate a blueprint revision for a target repo (returns errors/warnings; never executes).",
    inputSchema: {
      type: "object",
      properties: {
        blueprintId: { type: "string" },
        version: { type: "integer", minimum: 1 },
        repository: { type: "string", description: "Target owner/repository." },
      },
      required: ["blueprintId", "repository"],
      additionalProperties: false,
    },
  },
  {
    name: "blueprint_apply_plan",
    description: "Create a non-executing application plan pinning blueprint id, version, and hash for a target repo.",
    inputSchema: {
      type: "object",
      properties: {
        blueprintId: { type: "string" },
        version: { type: "integer", minimum: 1 },
        repository: { type: "string" },
      },
      required: ["blueprintId", "repository"],
      additionalProperties: false,
    },
  },
] as const;

export const BLUEPRINT_TOOL_NAMES: ReadonlySet<string> = new Set(
  BLUEPRINT_TOOLS.map((tool) => tool.name),
);
