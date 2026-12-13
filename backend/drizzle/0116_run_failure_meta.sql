-- fast-deploy: expansion-safe
ALTER TABLE "runs" ADD COLUMN IF NOT EXISTS "failure_meta" jsonb;
