import type { DocStatus } from "../wiki";

export const KNOWLEDGE_LIST_DEFAULT_LIMIT = 5;
export const KNOWLEDGE_LIST_MAX_LIMIT = 10;
export const KNOWLEDGE_DOC_STATUSES = [
  "draft",
  "published",
  "archived",
] as const satisfies readonly DocStatus[];

export const KNOWLEDGE_MANAGEMENT_TOOLS = [
  {
    name: "knowledge_draft_create",
    description:
      "Create an org knowledge draft (not searchable until published via knowledge_draft_publish).",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Draft title." },
        content: { type: "string", description: "Initial revision content." },
        collection: { type: "string", description: "Collection label (default wiki)." },
        slug: { type: "string", description: "Optional stable slug." },
        source: { type: "string", description: "Optional provenance label." },
      },
      required: ["title", "content"],
      additionalProperties: false,
    },
  },
  {
    name: "knowledge_draft_list",
    description: "List org knowledge drafts or documents (default status: draft).",
    inputSchema: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: ["draft", "published", "archived", "all"],
          description: "Status filter (default draft).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: KNOWLEDGE_LIST_MAX_LIMIT,
          description: `Max docs (1-${KNOWLEDGE_LIST_MAX_LIMIT}, default ${KNOWLEDGE_LIST_DEFAULT_LIMIT}).`,
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "knowledge_draft_get",
    description: "Read one org draft document and its latest revisions.",
    inputSchema: {
      type: "object",
      properties: {
        documentId: { type: "string", description: "Document id." },
      },
      required: ["documentId"],
      additionalProperties: false,
    },
  },
  {
    name: "knowledge_draft_update",
    description:
      "Append an immutable content revision to a draft (title edits unsupported; optional baseRevisionId guards conflicts).",
    inputSchema: {
      type: "object",
      properties: {
        documentId: { type: "string", description: "Draft id." },
        content: { type: "string", description: "Replacement content." },
        baseRevisionId: { type: "string", description: "Expected revision id for conflict check." },
        source: { type: "string", description: "Optional provenance label." },
      },
      required: ["documentId", "content"],
      additionalProperties: false,
    },
  },
  {
    name: "knowledge_draft_publish",
    description: "Publish a draft so it becomes searchable organization knowledge.",
    inputSchema: {
      type: "object",
      properties: {
        documentId: { type: "string", description: "Document id." },
        revisionId: { type: "string", description: "Revision id (default latest)." },
        baseRevisionId: { type: "string", description: "Expected revision id guard." },
        confirmPublish: { type: "boolean" },
        confirmationToken: { type: "string" },
      },
      required: ["documentId"],
      additionalProperties: false,
    },
  },
  {
    name: "knowledge_draft_archive",
    description: "Archive a knowledge document (preserves history, removes from retrieval).",
    inputSchema: {
      type: "object",
      properties: {
        documentId: { type: "string", description: "Document id." },
      },
      required: ["documentId"],
      additionalProperties: false,
    },
  },
] as const;

export const KNOWLEDGE_MANAGEMENT_TOOL_NAMES: ReadonlySet<string> = new Set(
  KNOWLEDGE_MANAGEMENT_TOOLS.map((tool) => tool.name),
);
