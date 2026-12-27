/**
 * OMNITRIX platform — canonical database schema.
 *
 * This file is the single source of truth for the platform database
 * (`omnitrix_platform`, PostgreSQL 16). The control API imports it directly;
 * `migrations/0000_init.sql` is the hand-written equivalent that bootstraps
 * the same shape on an empty database.
 *
 * Contract: CONTRACTS.md section D. Do not add columns without updating the
 * contract first (see CONTRACTS-CHANGES.md).
 *
 * Conventions
 *  - primary keys are `uuid` with a `gen_random_uuid()` default (pgcrypto)
 *  - timestamps are `timestamptz`, always stored in UTC
 *  - money is `numeric(precision, scale)` and therefore **string** in TS —
 *    keep it that way, never route money through a JS float
 *  - `inet` and `citext` are not native drizzle types, so they are declared
 *    as custom types below and require the matching Postgres extensions
 *  - `audit_events` is append-only; the guarantee lives in the migration
 *    trigger, not in this file (the ORM has no concept of triggers)
 */
import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  boolean,
  check,
  customType,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

/* -------------------------------------------------------------------------- */
/* Custom column types (extensions declared in the migration)                  */
/* -------------------------------------------------------------------------- */

/** Case-insensitive text. Requires `CREATE EXTENSION citext`. */
const citext = customType<{ data: string; driverData: string }>({
  dataType() {
    return 'citext';
  },
});

/** IPv4/IPv6 host address. Requires no extension (built into PostgreSQL). */
const inet = customType<{ data: string; driverData: string }>({
  dataType() {
    return 'inet';
  },
});

/* -------------------------------------------------------------------------- */
/* Enumerated domains (mirrored by CHECK constraints in the database)          */
/* -------------------------------------------------------------------------- */

export const USER_ROLES = ['admin', 'operator', 'developer', 'viewer'] as const;
export type UserRole = (typeof USER_ROLES)[number];

export const RESIDENCIES = ['local', 'external'] as const;
export type Residency = (typeof RESIDENCIES)[number];

export const MODEL_PROVIDERS = ['local', 'external'] as const;
export type ModelProvider = (typeof MODEL_PROVIDERS)[number];

export const NODE_ROLES = ['control', 'worker'] as const;
export type NodeRole = (typeof NODE_ROLES)[number];

export const API_KEY_STATUSES = ['active', 'blocked', 'expired'] as const;
export type ApiKeyStatus = (typeof API_KEY_STATUSES)[number];

export const AUDIT_RESULTS = ['ok', 'fail'] as const;
export type AuditResult = (typeof AUDIT_RESULTS)[number];

/* -------------------------------------------------------------------------- */
/* teams                                                                      */
/* -------------------------------------------------------------------------- */

export const teams = pgTable(
  'teams',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    /** Monthly budget in USD; NULL means "no budget cap". */
    budgetUsd: numeric('budget_usd', { precision: 10, scale: 2 }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('teams_name_key').on(t.name),
  ],
);

/* -------------------------------------------------------------------------- */
/* users                                                                      */
/* -------------------------------------------------------------------------- */

export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    email: citext('email').notNull(),
    name: text('name').notNull(),
    passwordHash: text('password_hash').notNull(),
    role: text('role').$type<UserRole>().notNull(),
    teamId: uuid('team_id').references(() => teams.id, { onDelete: 'set null' }),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
  },
  (t) => [
    // citext makes the uniqueness case-insensitive: Admin@x == admin@x.
    uniqueIndex('users_email_key').on(t.email),
    index('users_team_id_idx').on(t.teamId),
    check('users_role_check', sql`${t.role} in ('admin', 'operator', 'developer', 'viewer')`),
  ],
);

/* -------------------------------------------------------------------------- */
/* refresh_tokens                                                             */
/* -------------------------------------------------------------------------- */

export const refreshTokens = pgTable(
  'refresh_tokens',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** SHA-256 (hex) of the opaque refresh token — never the token itself. */
    tokenHash: text('token_hash').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revoked: boolean('revoked').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('refresh_tokens_user_id_idx').on(t.userId),
    index('refresh_tokens_token_hash_idx').on(t.tokenHash),
  ],
);

/* -------------------------------------------------------------------------- */
/* models                                                                     */
/* -------------------------------------------------------------------------- */

export const models = pgTable(
  'models',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    /** Name the upstream gateway (LiteLLM) knows this model by. */
    upstreamModel: text('upstream_model').notNull(),
    provider: text('provider').$type<ModelProvider>().notNull(),
    /** On-disk weight size in GB; NULL for models served off-site. */
    sizeGb: numeric('size_gb', { precision: 10, scale: 2 }),
    ctx: integer('ctx').notNull(),
    residency: text('residency').$type<Residency>().notNull(),
    status: text('status').notNull().default('ok'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('models_name_key').on(t.name),
    check('models_provider_check', sql`${t.provider} in ('local', 'external')`),
    check('models_residency_check', sql`${t.residency} in ('local', 'external')`),
  ],
);

/* -------------------------------------------------------------------------- */
/* nodes                                                                      */
/* -------------------------------------------------------------------------- */

export const nodes = pgTable(
  'nodes',
  {
    id: text('id').primaryKey(),
    host: text('host').notNull(),
    role: text('role').$type<NodeRole>().notNull(),
    ip: inet('ip').notNull(),
    residency: text('residency').$type<Residency>().notNull(),
    lastSeen: timestamp('last_seen', { withTimezone: true }),
    meta: jsonb('meta').$type<Record<string, unknown>>(),
  },
  (t) => [
    check('nodes_role_check', sql`${t.role} in ('control', 'worker')`),
    check('nodes_residency_check', sql`${t.residency} in ('local', 'external')`),
  ],
);

/* -------------------------------------------------------------------------- */
/* deployments                                                                */
/* -------------------------------------------------------------------------- */

export const deployments = pgTable(
  'deployments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    nodeId: text('node_id')
      .notNull()
      .references(() => nodes.id),
    modelId: uuid('model_id')
      .notNull()
      .references(() => models.id),
    lanIp: inet('lan_ip').notNull(),
    ctx: integer('ctx').notNull(),
    port: integer('port').notNull(),
    flags: text('flags'),
    status: text('status').notNull().default('pending'),
    step: text('step'),
    log: jsonb('log').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (t) => [
    index('deployments_status_idx').on(t.status),
    index('deployments_node_id_idx').on(t.nodeId),
    index('deployments_created_at_idx').on(t.createdAt),
  ],
);

/* -------------------------------------------------------------------------- */
/* api_keys                                                                   */
/* -------------------------------------------------------------------------- */

export const apiKeys = pgTable(
  'api_keys',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    alias: text('alias').notNull(),
    /** LiteLLM's internal key id (not the secret). */
    litellmKeyId: text('litellm_key_id').notNull(),
    /** Last 4–6 characters, for display only. */
    keySuffix: text('key_suffix').notNull(),
    teamId: uuid('team_id').references(() => teams.id, { onDelete: 'set null' }),
    models: text('models').array().notNull().default(sql`'{}'::text[]`),
    budgetUsd: numeric('budget_usd', { precision: 10, scale: 2 }),
    rpm: integer('rpm'),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    status: text('status').$type<ApiKeyStatus>().notNull().default('active'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('api_keys_alias_idx').on(t.alias),
    index('api_keys_team_id_idx').on(t.teamId),
    check('api_keys_status_check', sql`${t.status} in ('active', 'blocked', 'expired')`),
  ],
);

/* -------------------------------------------------------------------------- */
/* audit_events — APPEND ONLY                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Append-only audit log. `migrations/0000_init.sql` installs a BEFORE UPDATE
 * OR DELETE / TRUNCATE trigger that raises, so even a buggy service cannot
 * rewrite history. There are intentionally no foreign keys here: audit rows
 * must survive the deletion of the objects they describe.
 */
export const auditEvents = pgTable(
  'audit_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
    actor: text('actor').notNull(),
    action: text('action').notNull(),
    object: text('object').notNull(),
    result: text('result').$type<AuditResult>().notNull(),
    ip: inet('ip'),
    detail: jsonb('detail').$type<unknown>(),
  },
  (t) => [
    index('audit_events_at_idx').on(t.at),
    check('audit_events_result_check', sql`${t.result} in ('ok', 'fail')`),
  ],
);

/* -------------------------------------------------------------------------- */
/* spend_rollup                                                               */
/* -------------------------------------------------------------------------- */

/**
 * Pre-aggregated LiteLLM spend, one row per (bucket, model, key alias).
 * `bucket` is the start of the aggregation window (truncated to the bucket
 * size by the collector). Values are cumulative for that bucket, so the
 * collector upserts with `ON CONFLICT DO UPDATE`.
 */
export const spendRollup = pgTable(
  'spend_rollup',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    bucket: timestamp('bucket', { withTimezone: true }).notNull(),
    model: text('model').notNull(),
    keyAlias: text('key_alias').notNull(),
    requests: integer('requests').notNull().default(0),
    tokensIn: bigint('tokens_in', { mode: 'number' }).notNull().default(0),
    tokensOut: bigint('tokens_out', { mode: 'number' }).notNull().default(0),
    spendUsd: numeric('spend_usd', { precision: 12, scale: 6 }).notNull().default('0'),
  },
  (t) => [
    unique('spend_rollup_bucket_model_key_alias_key').on(t.bucket, t.model, t.keyAlias),
  ],
);

/* -------------------------------------------------------------------------- */
/* Inferred types — import these instead of re-declaring row shapes            */
/* -------------------------------------------------------------------------- */

export type Team = typeof teams.$inferSelect;
export type NewTeam = typeof teams.$inferInsert;

export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;

export type RefreshToken = typeof refreshTokens.$inferSelect;
export type NewRefreshToken = typeof refreshTokens.$inferInsert;

export type Model = typeof models.$inferSelect;
export type NewModel = typeof models.$inferInsert;

export type Node = typeof nodes.$inferSelect;
export type NewNode = typeof nodes.$inferInsert;

export type Deployment = typeof deployments.$inferSelect;
export type NewDeployment = typeof deployments.$inferInsert;

export type ApiKey = typeof apiKeys.$inferSelect;
export type NewApiKey = typeof apiKeys.$inferInsert;

export type AuditEvent = typeof auditEvents.$inferSelect;
export type NewAuditEvent = typeof auditEvents.$inferInsert;

export type SpendRollup = typeof spendRollup.$inferSelect;
export type NewSpendRollup = typeof spendRollup.$inferInsert;
