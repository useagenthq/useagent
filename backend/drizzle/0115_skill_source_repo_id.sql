-- fast-deploy: expansion-safe
-- GitHub's numeric repository id survives a rename or case change. Imported
-- skills learn it on their next import or resync; the operator backfill script
-- backend/scripts/backfill-skill-source-repo-ids.ts stamps older rows. Null
-- keeps the legacy name key working until then.
ALTER TABLE "skills" ADD COLUMN IF NOT EXISTS "source_repo_id" bigint;
