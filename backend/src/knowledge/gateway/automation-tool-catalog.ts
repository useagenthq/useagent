export const AUTOMATION_TOOLS = [
  {
    name: "automation_schema",
    description: "Describe the UseAgent automation contract and safety gates.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "automation_list",
    description: "List this organization's scheduled automations.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "automation_get",
    description: "Get one scheduled automation summary by id (omits full prompt body).",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Automation id." },
      },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "automation_create",
    description:
      "Create a scheduled automation (always created disabled until enabled via automation_update). Engine and model default to current run.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Automation name." },
        cron: { type: "string", description: "Five-field cron expression." },
        timezone: { type: "string", description: "IANA timezone (default UTC)." },
        prompt: { type: "string", description: "Scheduled run prompt." },
        engine: { type: "string" },
        model: { type: "string" },
        skill: {
          type: ["object", "null"],
          description: "Skill pin: { id, version? }.",
          additionalProperties: false,
          properties: {
            id: { type: "string" },
            version: { type: "number" },
          },
          required: ["id"],
        },
        repos: { type: "array", items: { type: "string" } },
        tags: { type: "array", items: { type: "string" } },
        delivery: { type: ["object", "null"], additionalProperties: true },
        notifications: { type: ["object", "null"], additionalProperties: true },
        concurrency: { type: ["object", "null"], additionalProperties: true },
        queue: { type: ["object", "null"], additionalProperties: true },
        costLimits: { type: ["object", "null"], additionalProperties: true },
        frequencyLimits: { type: ["object", "null"], additionalProperties: true },
        approvalPolicy: { type: ["object", "null"], additionalProperties: true },
        enablementPolicy: { type: ["object", "null"], additionalProperties: true },
      },
      required: ["name", "cron", "prompt"],
      additionalProperties: false,
    },
  },
  {
    name: "automation_update",
    description:
      "Update an existing automation. Enabling (enabled=true) requires explicit user approval.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Automation id." },
        name: { type: "string" },
        cron: { type: "string" },
        timezone: { type: "string", description: "IANA timezone." },
        prompt: { type: "string" },
        engine: { type: "string" },
        model: { type: "string" },
        skill: {
          type: ["object", "null"],
          description: "Skill pin { id, version? } or null to clear.",
          additionalProperties: false,
          properties: {
            id: { type: "string" },
            version: { type: "number" },
          },
        },
        repos: { type: "array", items: { type: "string" } },
        tags: { type: "array", items: { type: "string" } },
        delivery: { type: ["object", "null"], additionalProperties: true },
        notifications: { type: ["object", "null"], additionalProperties: true },
        concurrency: { type: ["object", "null"], additionalProperties: true },
        queue: { type: ["object", "null"], additionalProperties: true },
        costLimits: { type: ["object", "null"], additionalProperties: true },
        frequencyLimits: { type: ["object", "null"], additionalProperties: true },
        approvalPolicy: { type: ["object", "null"], additionalProperties: true },
        enablementPolicy: { type: ["object", "null"], additionalProperties: true },
        enabled: { type: "boolean" },
        confirmEnable: { type: "boolean" },
      },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "automation_run_now",
    description: "Manually trigger an existing automation now and record a manual firing.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Automation id." },
      },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "automation_history",
    description: "Read firing history and linked run status for one automation.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Automation id." },
      },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "automation_delete",
    description: "Delete an automation and its firing history.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Automation id." },
      },
      required: ["id"],
      additionalProperties: false,
    },
  },
] as const;

export const AUTOMATION_TOOL_NAMES: ReadonlySet<string> = new Set(
  AUTOMATION_TOOLS.map((tool) => tool.name),
);

export const AUTOMATION_CONTRACT = {
  version: "r10",
  identity: "org_id, user_id, thread_id, and run_id are derived only from the signed gateway capability",
  create: "always disabled; enabled is rejected on automation_create",
  enable: "requires enabled=true and confirmEnable=true; engine/model and required integrations are checked before enabling",
  execution: "scheduled runs carry typed repos and pinned skill/playbook references separately from the prompt",
  promptOutput: "tool responses return bounded summaries and prompt previews, not full prompt bodies",
  fields: {
    required: ["name", "cron", "prompt"],
    optional: [
      "timezone",
      "engine",
      "model",
      "skill",
      "repos",
      "tags",
      "delivery",
      "notifications",
      "concurrency",
      "queue",
      "costLimits",
      "frequencyLimits",
      "approvalPolicy",
      "enablementPolicy",
    ],
    serverDerived: ["org_id", "user_id", "run_actor_id"],
  },
} as const;
