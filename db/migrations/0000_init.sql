-- ============================================================================
-- OMNITRIX platform — 0000_init
-- ----------------------------------------------------------------------------
-- Baseline schema for the `omnitrix_platform` database (PostgreSQL 16).
-- This file is the hand-written twin of `db/schema.ts`; keep them in sync.
-- Drizzle Kit applies it in tag order (`0000_init` in meta/_journal.json) and
-- wraps the whole file in a transaction.
--
-- Idempotency: every statement is guarded with IF NOT EXISTS, so applying this
-- file twice is a no-op. Consequence: foreign keys are declared inline in
-- CREATE TABLE, because `ALTER TABLE ... ADD CONSTRAINT` has no IF NOT EXISTS
-- form. If a table already exists, its FKs are assumed to exist too.
--
-- Extensions: citext (case-insensitive email) and pgcrypto
-- (gen_random_uuid()). Both ship with the official postgres:16 image.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS citext;
--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS pgcrypto;
--> statement-breakpoint

-- ----------------------------------------------------------------------------
-- teams — billing / quota grouping. budget_usd NULL means "no cap".
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS "teams" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"budget_usd" numeric(10, 2),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "teams_name_key" ON "teams" USING btree ("name");
--> statement-breakpoint

-- ----------------------------------------------------------------------------
-- users — console identity. `email` is citext, so uniqueness and lookups are
-- case-insensitive. `password_hash` holds an argon2id PHC string; never a
-- plaintext or reversible value.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"email" citext NOT NULL,
	"name" text NOT NULL,
	"password_hash" text NOT NULL,
	"role" text NOT NULL,
	"team_id" uuid,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_login_at" timestamp with time zone,
	CONSTRAINT "users_role_check" CHECK ("users"."role" in ('admin', 'operator', 'developer', 'viewer')),
	CONSTRAINT "users_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE set null ON UPDATE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "users_email_key" ON "users" USING btree ("email");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "users_team_id_idx" ON "users" USING btree ("team_id");
--> statement-breakpoint

-- ----------------------------------------------------------------------------
-- refresh_tokens — one row per issued refresh token. `token_hash` is a SHA-256
-- of the opaque token, so a database leak does not hand out sessions. Cascade
-- on user delete: deactivating a user must revoke their sessions.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS "refresh_tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "refresh_tokens_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "refresh_tokens_user_id_idx" ON "refresh_tokens" USING btree ("user_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "refresh_tokens_token_hash_idx" ON "refresh_tokens" USING btree ("token_hash");
--> statement-breakpoint

-- ----------------------------------------------------------------------------
-- models — catalog of servable models. `provider`/`residency` distinguish a
-- weight set running on our own nodes from a model served elsewhere (egress).
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS "models" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"upstream_model" text NOT NULL,
	"provider" text NOT NULL,
	"size_gb" numeric(10, 2),
	"ctx" integer NOT NULL,
	"residency" text NOT NULL,
	"status" text DEFAULT 'ok' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "models_provider_check" CHECK ("models"."provider" in ('local', 'external')),
	CONSTRAINT "models_residency_check" CHECK ("models"."residency" in ('local', 'external'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "models_name_key" ON "models" USING btree ("name");
--> statement-breakpoint

-- ----------------------------------------------------------------------------
-- nodes — the LXD fleet. `id` is a readable natural key ('node1'..'node4')
-- because it is used in URLs and in deployment records.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS "nodes" (
	"id" text PRIMARY KEY NOT NULL,
	"host" text NOT NULL,
	"role" text NOT NULL,
	"ip" inet NOT NULL,
	"residency" text NOT NULL,
	"last_seen" timestamp with time zone,
	"meta" jsonb,
	CONSTRAINT "nodes_role_check" CHECK ("nodes"."role" in ('control', 'worker')),
	CONSTRAINT "nodes_residency_check" CHECK ("nodes"."residency" in ('local', 'external'))
);
--> statement-breakpoint

-- ----------------------------------------------------------------------------
-- deployments — one model instance being placed on one node. `log` is a JSONB
-- array of progress lines in chronological order; `step` moves as the deploy
-- advances. Rows are kept as history, so node/model references are RESTRICT
-- (no action) rather than CASCADE.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS "deployments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"node_id" text NOT NULL,
	"model_id" uuid NOT NULL,
	"lan_ip" inet NOT NULL,
	"ctx" integer NOT NULL,
	"port" integer NOT NULL,
	"flags" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"step" text,
	"log" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "deployments_node_id_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."nodes"("id") ON DELETE no action ON UPDATE no action,
	CONSTRAINT "deployments_model_id_models_id_fk" FOREIGN KEY ("model_id") REFERENCES "public"."models"("id") ON DELETE no action ON UPDATE no action,
	CONSTRAINT "deployments_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "deployments_status_idx" ON "deployments" USING btree ("status");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "deployments_node_id_idx" ON "deployments" USING btree ("node_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "deployments_created_at_idx" ON "deployments" USING btree ("created_at");
--> statement-breakpoint

-- ----------------------------------------------------------------------------
-- api_keys — LiteLLM key metadata. The secret itself lives in LiteLLM; this
-- table only stores the alias, the upstream id and a short suffix for display.
-- `models` is the allow-list handed to LiteLLM.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS "api_keys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"alias" text NOT NULL,
	"litellm_key_id" text NOT NULL,
	"key_suffix" text NOT NULL,
	"team_id" uuid,
	"models" text[] DEFAULT '{}'::text[] NOT NULL,
	"budget_usd" numeric(10, 2),
	"rpm" integer,
	"expires_at" timestamp with time zone,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "api_keys_status_check" CHECK ("api_keys"."status" in ('active', 'blocked', 'expired')),
	CONSTRAINT "api_keys_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE set null ON UPDATE no action
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "api_keys_alias_idx" ON "api_keys" USING btree ("alias");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "api_keys_team_id_idx" ON "api_keys" USING btree ("team_id");
--> statement-breakpoint

-- ----------------------------------------------------------------------------
-- audit_events — APPEND-ONLY. See the trigger section at the bottom of this
-- file: UPDATE / DELETE / TRUNCATE all raise. No foreign keys on purpose —
-- an audit row must survive the deletion of the object it describes.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS "audit_events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"actor" text NOT NULL,
	"action" text NOT NULL,
	"object" text NOT NULL,
	"result" text NOT NULL,
	"ip" inet,
	"detail" jsonb,
	CONSTRAINT "audit_events_result_check" CHECK ("audit_events"."result" in ('ok', 'fail'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "audit_events_at_idx" ON "audit_events" USING btree ("at");
--> statement-breakpoint

COMMENT ON TABLE "audit_events" IS
	'Append-only audit log. UPDATE/DELETE/TRUNCATE raise via trigger; write new rows instead.';
--> statement-breakpoint

-- ----------------------------------------------------------------------------
-- spend_rollup — pre-aggregated LiteLLM spend, one row per (bucket, model,
-- key). The unique constraint is the upsert target for the collector.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS "spend_rollup" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"bucket" timestamp with time zone NOT NULL,
	"model" text NOT NULL,
	"key_alias" text NOT NULL,
	"requests" integer DEFAULT 0 NOT NULL,
	"tokens_in" bigint DEFAULT 0 NOT NULL,
	"tokens_out" bigint DEFAULT 0 NOT NULL,
	"spend_usd" numeric(12, 6) DEFAULT '0' NOT NULL,
	CONSTRAINT "spend_rollup_bucket_model_key_alias_key" UNIQUE("bucket","model","key_alias")
);
--> statement-breakpoint

-- ============================================================================
-- APPEND-ONLY ENFORCEMENT for audit_events
-- ----------------------------------------------------------------------------
-- The application never issues UPDATE or DELETE against audit_events, but
-- intent is not a guarantee: a buggy route, a stray psql session or a future
-- migration could rewrite history. The trigger turns that into a hard error.
--
-- The REVOKE below is defence in depth for non-owner roles. It does not stop
-- the table owner (owners bypass privileges, and the app role in this stack
-- owns the schema), which is exactly why the trigger — not the grant — is the
-- real guard.
-- ============================================================================

CREATE OR REPLACE FUNCTION omnitrix_audit_append_only() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
	RAISE EXCEPTION 'audit_events is append-only: % is rejected', TG_OP
		USING ERRCODE = '42501',
		      HINT = 'Insert a new audit event instead of modifying or deleting existing rows.';
END;
$fn$;
--> statement-breakpoint

DROP TRIGGER IF EXISTS audit_events_no_update_delete ON "audit_events";
--> statement-breakpoint
CREATE TRIGGER audit_events_no_update_delete
	BEFORE UPDATE OR DELETE ON "audit_events"
	FOR EACH ROW EXECUTE FUNCTION omnitrix_audit_append_only();
--> statement-breakpoint

-- Row-level triggers do not fire for TRUNCATE, so it gets its own statement
-- trigger. Without this, `TRUNCATE audit_events` would silently erase history.
DROP TRIGGER IF EXISTS audit_events_no_truncate ON "audit_events";
--> statement-breakpoint
CREATE TRIGGER audit_events_no_truncate
	BEFORE TRUNCATE ON "audit_events"
	FOR EACH STATEMENT EXECUTE FUNCTION omnitrix_audit_append_only();
--> statement-breakpoint

REVOKE UPDATE, DELETE, TRUNCATE ON "audit_events" FROM PUBLIC;
