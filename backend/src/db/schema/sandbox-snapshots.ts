import type { SandboxProviderKind } from "@useagent/sandbox-contract";
import { index, integer, pgTable, text, timestamp } from "drizzle-orm/pg-core";

export type SandboxSnapshotStatus = "active" | "invalidated" | "expired";

/**
 * Reusable prepared-repository sandbox snapshots, strictly isolated by orgId.
 * Each active row represents a snapshot captured after repository clone +
 * dependency/setup preparation succeeded for a specific (org, repo, branch,
 * provider, fingerprint).
 */
export const sandboxSnapshots = pgTable(
  "sandbox_snapshots",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull(),
    repo: text("repo").notNull(),
    branch: text("branch").notNull(),
    providerKind: text("provider_kind").$type<SandboxProviderKind>().notNull(),
    fingerprint: text("fingerprint").notNull(),
    providerSnapshotId: text("provider_snapshot_id").notNull(),
    setupDurationMs: integer("setup_duration_ms").notNull(),
    status: text("status").$type<SandboxSnapshotStatus>().notNull().default("active"),
    invalidationReason: text("invalidation_reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    invalidatedAt: timestamp("invalidated_at", { withTimezone: true }),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  },
  (t) => [
    index("idx_sandbox_snapshots_lookup").on(
      t.orgId,
      t.repo,
      t.branch,
      t.providerKind,
      t.status,
    ),
    index("idx_sandbox_snapshots_expires").on(t.status, t.expiresAt),
  ],
);
