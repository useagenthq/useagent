-- fast-deploy: expansion-safe
ALTER TABLE "github_publication_receipts"
  ADD COLUMN IF NOT EXISTS "verification_proof" jsonb;
