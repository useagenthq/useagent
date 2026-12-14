// Aggregated schema barrel. The event-sourced tables are split per domain under
// ./schema/*; this file re-exports EVERYTHING so `../db/schema` stays the single
// import path for every consumer and drizzle-kit sees the whole schema.
export * from "./schema/runs";
export * from "./schema/run-feedback";
export * from "./schema/commands";
export * from "./schema/provider-events";
export * from "./schema/approvals";
export * from "./schema/canonical";
export * from "./schema/skills";
export * from "./schema/learning";
export * from "./schema/secrets";
export * from "./schema/api-keys";
export * from "./schema/integrations";
export * from "./schema/provider-connections";
export * from "./schema/slack";
export * from "./schema/slack-identity";
export * from "./schema/artifacts";
export * from "./schema/uploads";
export * from "./schema/memory";
export * from "./schema/reconcile";
export * from "./schema/schedules";
export * from "./schema/fleet";
export * from "./schema/fleet-batches";
export * from "./schema/projects";
export * from "./schema/tasks";
export * from "./schema/github-publication";
export * from "./schema/free-models";
export * from "./schema/executions";
export * from "./schema/finished-work";
export * from "./schema/artifact-quality";
export * from "./schema/thread-relationships";
export * from "./schema/sandbox-labels";
export * from "./schema/sandbox-snapshots";
export * from "./schema/bots";
export * from "./schema/bot-handoffs";
export * from "./schema/runners";
export * from "./schema/spend";
export * from "./schema/sandbox-minutes";
export * from "./schema/session-command-catalogs";
export * from "./schema/runtime-artifact-verifications";

// Re-export the better-auth tables so drizzle-kit sees the whole schema and
// the drizzle adapter can resolve every model.
export * from "./auth-schema";
