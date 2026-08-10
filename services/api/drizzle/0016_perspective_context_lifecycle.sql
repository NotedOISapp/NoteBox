-- Perspective Context v1: immutable revision provenance, atomic generation
-- lifecycle, quota reservations, active lineage, and legacy-safe accounting.
DO $$ BEGIN CREATE TYPE "perspective_generation_mode" AS ENUM ('FULL_SET', 'SINGLE_STATE'); EXCEPTION WHEN duplicate_object THEN null; END $$;
DO $$ BEGIN CREATE TYPE "perspective_generation_status" AS ENUM ('pending', 'generating', 'completed', 'failed'); EXCEPTION WHEN duplicate_object THEN null; END $$;
DO $$ BEGIN CREATE TYPE "perspective_snapshot_status" AS ENUM ('sealed', 'deleted'); EXCEPTION WHEN duplicate_object THEN null; END $$;
DO $$ BEGIN CREATE TYPE "perspective_receipt_state" AS ENUM ('eligible_included', 'eligible_excluded', 'unresolved_authorization', 'unresolved_processing', 'blocked_security', 'invalid_or_orphaned'); EXCEPTION WHEN duplicate_object THEN null; END $$;
DO $$ BEGIN CREATE TYPE "perspective_reservation_status" AS ENUM ('reserved', 'consumed', 'released'); EXCEPTION WHEN duplicate_object THEN null; END $$;
DO $$ BEGIN CREATE TYPE "perspective_provenance_status" AS ENUM ('revision_proven', 'legacy_unproven'); EXCEPTION WHEN duplicate_object THEN null; END $$;
DO $$ BEGIN CREATE TYPE "perspective_initial_usage_status" AS ENUM ('unused', 'used_legacy', 'ambiguous', 'revision_proven'); EXCEPTION WHEN duplicate_object THEN null; END $$;
--> statement-breakpoint

CREATE TABLE "receipt_extraction_revisions" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "receipt_id" uuid NOT NULL REFERENCES "receipts"("id") ON DELETE CASCADE,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "extracted_text" text NOT NULL,
  "content_digest" text NOT NULL,
  "strategy_version" text NOT NULL,
  "search_eligible" boolean DEFAULT true NOT NULL,
  "deleted_at" timestamp,
  "created_at" timestamp DEFAULT now() NOT NULL
);
CREATE UNIQUE INDEX "receipt_extraction_revision_digest_unique" ON "receipt_extraction_revisions" ("receipt_id", "content_digest");
CREATE INDEX "receipt_extraction_revisions_user_id_idx" ON "receipt_extraction_revisions" ("user_id");

INSERT INTO "receipt_extraction_revisions" ("receipt_id", "user_id", "extracted_text", "content_digest", "strategy_version", "created_at")
SELECT o."receipt_id", r."user_id", o."extracted_text", md5(o."extracted_text"), 'legacy-ocr-v1', o."created_at"
FROM "ocr_texts" o JOIN "receipts" r ON r."id" = o."receipt_id"
ON CONFLICT ("receipt_id", "content_digest") DO NOTHING;

CREATE TABLE "receipt_ai_authorizations" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "receipt_id" uuid NOT NULL REFERENCES "receipts"("id") ON DELETE CASCADE,
  "extraction_revision_id" uuid NOT NULL REFERENCES "receipt_extraction_revisions"("id") ON DELETE CASCADE,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "authorized_at" timestamp DEFAULT now() NOT NULL,
  "revoked_at" timestamp,
  "policy_version" text NOT NULL
);
CREATE UNIQUE INDEX "receipt_ai_authorization_revision_unique" ON "receipt_ai_authorizations" ("receipt_id", "extraction_revision_id");
CREATE INDEX "receipt_ai_authorizations_user_id_idx" ON "receipt_ai_authorizations" ("user_id");
--> statement-breakpoint

CREATE TABLE "perspective_generation_profiles" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "provider" text NOT NULL, "model" text NOT NULL,
  "generation_mode" "perspective_generation_mode" NOT NULL,
  "prompt_version" text NOT NULL, "schema_version" text NOT NULL,
  "tokenizer_version" text NOT NULL, "selected_context_budget" integer NOT NULL,
  "search_normalization_version" text, "safety_profile_version" text NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "perspective_generation_profiles_budget_check" CHECK ("selected_context_budget" > 0)
);
CREATE INDEX "perspective_generation_profiles_user_id_idx" ON "perspective_generation_profiles" ("user_id");

CREATE TABLE "perspective_context_snapshots" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "base_note_id" uuid NOT NULL REFERENCES "notes"("id") ON DELETE CASCADE,
  "status" "perspective_snapshot_status" DEFAULT 'sealed' NOT NULL,
  "context_version" text NOT NULL, "provenance" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "context_payload_digest" text NOT NULL, "sealed_at" timestamp DEFAULT now() NOT NULL
);
CREATE INDEX "perspective_context_snapshots_user_note_idx" ON "perspective_context_snapshots" ("user_id", "base_note_id");

CREATE TABLE "perspective_context_notes" (
  "snapshot_id" uuid NOT NULL REFERENCES "perspective_context_snapshots"("id") ON DELETE CASCADE,
  "note_id" uuid NOT NULL REFERENCES "notes"("id") ON DELETE CASCADE,
  "note_version_id" uuid NOT NULL REFERENCES "note_versions"("id") ON DELETE RESTRICT,
  "box_id" uuid NOT NULL REFERENCES "boxes"("id") ON DELETE RESTRICT,
  "is_base_note" boolean DEFAULT false NOT NULL,
  PRIMARY KEY ("snapshot_id", "note_id")
);

CREATE TABLE "perspective_context_add_mores" (
  "snapshot_id" uuid NOT NULL REFERENCES "perspective_context_snapshots"("id") ON DELETE CASCADE,
  "add_more_id" uuid NOT NULL REFERENCES "add_mores"("id") ON DELETE RESTRICT,
  "note_id" uuid NOT NULL REFERENCES "notes"("id") ON DELETE RESTRICT,
  PRIMARY KEY ("snapshot_id", "add_more_id")
);

CREATE TABLE "perspective_context_receipts" (
  "snapshot_id" uuid NOT NULL REFERENCES "perspective_context_snapshots"("id") ON DELETE CASCADE,
  "receipt_id" uuid NOT NULL REFERENCES "receipts"("id") ON DELETE CASCADE,
  "parent_note_id" uuid NOT NULL REFERENCES "notes"("id") ON DELETE RESTRICT,
  "extraction_revision_id" uuid REFERENCES "receipt_extraction_revisions"("id") ON DELETE CASCADE,
  "state" "perspective_receipt_state" NOT NULL, "included" boolean DEFAULT false NOT NULL,
  PRIMARY KEY ("snapshot_id", "receipt_id")
);
--> statement-breakpoint

CREATE TABLE "perspective_generation_sets" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "base_note_id" uuid NOT NULL REFERENCES "notes"("id") ON DELETE CASCADE,
  "context_snapshot_id" uuid NOT NULL REFERENCES "perspective_context_snapshots"("id") ON DELETE CASCADE,
  "generation_profile_id" uuid NOT NULL REFERENCES "perspective_generation_profiles"("id") ON DELETE RESTRICT,
  "mode" "perspective_generation_mode" NOT NULL, "target_state" "perspective_type",
  "status" "perspective_generation_status" DEFAULT 'pending' NOT NULL,
  "idempotency_key_hash" text NOT NULL, "request_hash" text NOT NULL,
  "selected_context_token_count" integer NOT NULL, "provider_input_digest" text,
  "provider_attempt_key" text, "attempt_id" uuid,
  "pending_expires_at" timestamp NOT NULL, "generating_started_at" timestamp,
  "lease_expires_at" timestamp, "last_heartbeat_at" timestamp, "recovery_attempt_id" uuid,
  "failure_code" text, "failure_stage" text, "completed_at" timestamp, "failed_at" timestamp,
  "created_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "perspective_generation_mode_target_check" CHECK (("mode" = 'FULL_SET' AND "target_state" IS NULL) OR ("mode" = 'SINGLE_STATE' AND "target_state" IS NOT NULL)),
  CONSTRAINT "perspective_generation_token_count_check" CHECK ("selected_context_token_count" >= 0)
);
CREATE UNIQUE INDEX "perspective_generation_idempotency_unique" ON "perspective_generation_sets" ("user_id", "idempotency_key_hash");
CREATE INDEX "perspective_generation_note_status_idx" ON "perspective_generation_sets" ("user_id", "base_note_id", "status");
CREATE UNIQUE INDEX "perspective_generation_nonterminal_note_unique" ON "perspective_generation_sets" ("base_note_id") WHERE "status" IN ('pending', 'generating');

CREATE TABLE "note_perspective_states" (
  "note_id" uuid PRIMARY KEY REFERENCES "notes"("id") ON DELETE CASCADE,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "active_generation_set_id" uuid REFERENCES "perspective_generation_sets"("id") ON DELETE SET NULL,
  "active_context_snapshot_id" uuid REFERENCES "perspective_context_snapshots"("id") ON DELETE SET NULL,
  "initial_usage_status" "perspective_initial_usage_status" DEFAULT 'unused' NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "note_perspective_active_pair_check" CHECK (("active_generation_set_id" IS NULL) = ("active_context_snapshot_id" IS NULL))
);
CREATE INDEX "note_perspective_states_user_id_idx" ON "note_perspective_states" ("user_id");

CREATE TABLE "perspective_usage_ledger" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "generation_set_id" uuid NOT NULL REFERENCES "perspective_generation_sets"("id") ON DELETE CASCADE,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "note_id" uuid NOT NULL REFERENCES "notes"("id") ON DELETE CASCADE,
  "reservation_status" "perspective_reservation_status" DEFAULT 'reserved' NOT NULL,
  "units" integer NOT NULL, "plan" "entitlement_plan" NOT NULL,
  "reserved_at" timestamp DEFAULT now() NOT NULL, "consumed_at" timestamp, "released_at" timestamp,
  CONSTRAINT "perspective_usage_units_check" CHECK ("units" >= 0)
);
CREATE UNIQUE INDEX "perspective_usage_generation_unique" ON "perspective_usage_ledger" ("generation_set_id");
CREATE INDEX "perspective_usage_user_note_idx" ON "perspective_usage_ledger" ("user_id", "note_id");

CREATE TABLE "perspective_migration_audits" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "note_id" uuid NOT NULL REFERENCES "notes"("id") ON DELETE CASCADE,
  "classification" "perspective_initial_usage_status" NOT NULL,
  "legacy_row_count" integer NOT NULL, "reason_code" text NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL
);
CREATE UNIQUE INDEX "perspective_migration_audits_note_unique" ON "perspective_migration_audits" ("note_id");
--> statement-breakpoint

ALTER TABLE "ai_responses" ADD COLUMN "generation_set_id" uuid REFERENCES "perspective_generation_sets"("id") ON DELETE CASCADE;
ALTER TABLE "ai_responses" ADD COLUMN "context_snapshot_id" uuid REFERENCES "perspective_context_snapshots"("id") ON DELETE CASCADE;
ALTER TABLE "ai_responses" ADD COLUMN "generation_profile_id" uuid REFERENCES "perspective_generation_profiles"("id") ON DELETE RESTRICT;
ALTER TABLE "ai_responses" ADD COLUMN "provenance_status" "perspective_provenance_status" DEFAULT 'legacy_unproven' NOT NULL;
DROP INDEX IF EXISTS "ai_responses_current_perspective_unique";
CREATE UNIQUE INDEX "ai_responses_current_snapshot_perspective_unique" ON "ai_responses" ("user_id", "context_snapshot_id", "perspective_type") WHERE "is_current" = true AND "context_snapshot_id" IS NOT NULL;
--> statement-breakpoint

-- Do not fabricate snapshots for legacy output. Only quota status is backfilled.
INSERT INTO "note_perspective_states" ("note_id", "user_id", "initial_usage_status")
SELECT n."id", n."user_id",
  CASE WHEN COUNT(DISTINCT a."perspective_type") FILTER (WHERE a."response_text" IS NOT NULL) = 3 THEN 'used_legacy'::"perspective_initial_usage_status"
       WHEN COUNT(a."id") = 0 THEN 'unused'::"perspective_initial_usage_status"
       ELSE 'ambiguous'::"perspective_initial_usage_status" END
FROM "notes" n LEFT JOIN "ai_responses" a ON a."note_id" = n."id" AND a."user_id" = n."user_id"
GROUP BY n."id", n."user_id"
ON CONFLICT ("note_id") DO NOTHING;

INSERT INTO "perspective_migration_audits" ("user_id", "note_id", "classification", "legacy_row_count", "reason_code")
SELECT nps."user_id", nps."note_id", 'ambiguous', COUNT(a."id"), 'LEGACY_ROWS_INCOMPLETE_OR_INCONSISTENT'
FROM "note_perspective_states" nps LEFT JOIN "ai_responses" a ON a."note_id" = nps."note_id"
WHERE nps."initial_usage_status" = 'ambiguous'
GROUP BY nps."user_id", nps."note_id"
ON CONFLICT ("note_id") DO NOTHING;
--> statement-breakpoint

-- Every new personal-data table is owner-scoped. Backend recovery workers must
-- set app.perspective_worker=true on their dedicated transaction.
DO $$ DECLARE table_name text; BEGIN
  FOREACH table_name IN ARRAY ARRAY['receipt_extraction_revisions','receipt_ai_authorizations','perspective_generation_profiles','perspective_context_snapshots','perspective_generation_sets','note_perspective_states','perspective_usage_ledger','perspective_migration_audits']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('CREATE POLICY %I ON %I FOR ALL USING (user_id = NULLIF(current_setting(''app.current_user_id'', true), '''')::uuid OR current_setting(''app.perspective_worker'', true) = ''true'') WITH CHECK (user_id = NULLIF(current_setting(''app.current_user_id'', true), '''')::uuid OR current_setting(''app.perspective_worker'', true) = ''true'')', table_name || '_owner_policy', table_name);
  END LOOP;
END $$;

ALTER TABLE "perspective_context_notes" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "perspective_context_add_mores" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "perspective_context_receipts" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "perspective_context_notes_owner_policy" ON "perspective_context_notes" FOR ALL USING (EXISTS (SELECT 1 FROM "perspective_context_snapshots" s WHERE s."id" = "snapshot_id" AND (s."user_id" = NULLIF(current_setting('app.current_user_id', true), '')::uuid OR current_setting('app.perspective_worker', true) = 'true')));
CREATE POLICY "perspective_context_add_mores_owner_policy" ON "perspective_context_add_mores" FOR ALL USING (EXISTS (SELECT 1 FROM "perspective_context_snapshots" s WHERE s."id" = "snapshot_id" AND (s."user_id" = NULLIF(current_setting('app.current_user_id', true), '')::uuid OR current_setting('app.perspective_worker', true) = 'true')));
CREATE POLICY "perspective_context_receipts_owner_policy" ON "perspective_context_receipts" FOR ALL USING (EXISTS (SELECT 1 FROM "perspective_context_snapshots" s WHERE s."id" = "snapshot_id" AND (s."user_id" = NULLIF(current_setting('app.current_user_id', true), '')::uuid OR current_setting('app.perspective_worker', true) = 'true')));
