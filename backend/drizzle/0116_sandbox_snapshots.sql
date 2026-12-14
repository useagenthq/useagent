-- fast-deploy: expansion-safe
CREATE TABLE IF NOT EXISTS "sandbox_snapshots" (
  "id" text PRIMARY KEY NOT NULL,
  "org_id" text NOT NULL,
  "repo" text NOT NULL,
  "branch" text NOT NULL,
  "provider_kind" text NOT NULL,
  "fingerprint" text NOT NULL,
  "provider_snapshot_id" text NOT NULL,
  "setup_duration_ms" integer NOT NULL,
  "status" text DEFAULT 'active' NOT NULL,
  "invalidation_reason" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "invalidated_at" timestamp with time zone,
  "last_used_at" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_sandbox_snapshots_lookup" ON "sandbox_snapshots" USING btree ("org_id","repo","branch","provider_kind","status");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_sandbox_snapshots_expires" ON "sandbox_snapshots" USING btree ("status","expires_at");
--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN IF NOT EXISTS "setup_metadata" jsonb;
