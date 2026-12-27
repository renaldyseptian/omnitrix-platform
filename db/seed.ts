/**
 * OMNITRIX platform — idempotent seed.
 *
 * Safe to run any number of times:
 *   - teams / models / nodes are upserted on their natural keys
 *   - users are upserted on email, but `password_hash` is NEVER overwritten,
 *     so re-running does not reset a password an operator has since changed
 *   - audit_events rows are appended (that table is append-only by design);
 *     a re-run therefore adds a new `seed.run` entry, which is the point of
 *     an audit log
 *
 * Usage:
 *   npm run seed
 *   DATABASE_URL=postgres://... SEED_ADMIN_PASSWORD='...' npm run seed
 */
import 'dotenv/config';
import argon2 from 'argon2';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import {
  auditEvents,
  models,
  nodes,
  teams,
  users,
  type ModelProvider,
  type NewAuditEvent,
  type NodeRole,
  type Residency,
  type UserRole,
} from './schema';

const DEFAULT_DATABASE_URL = 'postgres://omnitrix:omnitrix@127.0.0.1:5433/omnitrix_platform';
const DEFAULT_ADMIN_PASSWORD = 'omnitrix2026';

const ADMIN_EMAIL = 'admin@omnitrix.local';

/** Teams: `platform` carries the production quota, `research` the experiments. */
const TEAM_SEED: ReadonlyArray<{ name: string; budgetUsd: string }> = [
  { name: 'platform', budgetUsd: '200.00' },
  { name: 'research', budgetUsd: '80.00' },
];

type ModelSeed = {
  name: string;
  upstreamModel: string;
  provider: ModelProvider;
  sizeGb: string | null;
  ctx: number;
  residency: Residency;
  status: string;
};

/** Model catalog. `size_gb` is NULL for models served off-site. */
const MODEL_SEED: ReadonlyArray<ModelSeed> = [
  {
    name: 'qwen4-35b-a3b',
    upstreamModel: 'qwen4-35b-a3b',
    provider: 'local',
    sizeGb: '46.00',
    ctx: 65536,
    residency: 'local',
    status: 'ok',
  },
  {
    name: 'gpt-oss-20b',
    upstreamModel: 'gpt-oss-20b',
    provider: 'local',
    sizeGb: '23.00',
    ctx: 32768,
    residency: 'local',
    status: 'ok',
  },
  {
    name: 'qwen3.8-27b',
    upstreamModel: 'qwen3.8-27b',
    provider: 'local',
    sizeGb: '44.00',
    ctx: 32768,
    residency: 'local',
    status: 'ok',
  },
  {
    // External route: served by DeepSeek, so it is egress by definition.
    name: 'deepseek/deepseek-v4.1-flash',
    upstreamModel: 'deepseek/deepseek-v4.1-flash',
    provider: 'external',
    sizeGb: null,
    ctx: 1048576,
    residency: 'external',
    status: 'ok',
  },
];

type NodeSeed = {
  id: string;
  host: string;
  role: NodeRole;
  ip: string;
  residency: Residency;
  meta: Record<string, unknown>;
};

/** The four LXD nodes that make up the workstation cluster. */
const NODE_SEED: ReadonlyArray<NodeSeed> = [
  { id: 'node1', host: 'node1', role: 'control', ip: '192.168.1.10', residency: 'local', meta: { source: 'seed' } },
  { id: 'node2', host: 'node2', role: 'worker', ip: '192.168.1.11', residency: 'local', meta: { source: 'seed' } },
  { id: 'node3', host: 'node3', role: 'worker', ip: '192.168.1.13', residency: 'local', meta: { source: 'seed' } },
  { id: 'node4', host: 'node4', role: 'worker', ip: '192.168.1.12', residency: 'local', meta: { source: 'seed' } },
];

/** Masks the password in a connection string before it is logged. */
function redactUrl(url: string): string {
  return url.replace(/:\/\/([^:/@]+):[^@]*@/, '://$1:***@');
}

async function main(): Promise<void> {
  const connectionString = process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL;
  const adminPassword = process.env.SEED_ADMIN_PASSWORD ?? DEFAULT_ADMIN_PASSWORD;
  const usingDefaultPassword = process.env.SEED_ADMIN_PASSWORD === undefined;

  console.log(`OMNITRIX seed → ${redactUrl(connectionString)}`);

  // One connection is plenty for a seed and keeps the script cheap on the VM.
  const pool = new Pool({ connectionString, max: 1 });
  const db = drizzle(pool);

  try {
    // One argon2id hash, reused by all seeded users. OWASP-minimum parameters
    // (19 MiB, t=2, p=1) keep this fast on a 12 GiB box.
    const passwordHash = await argon2.hash(adminPassword, {
      type: argon2.argon2id,
      memoryCost: 19456,
      timeCost: 2,
      parallelism: 1,
    });

    /* ---------------------------------------------------------------- teams */
    const teamRows = await db
      .insert(teams)
      .values(TEAM_SEED.map((team) => ({ name: team.name, budgetUsd: team.budgetUsd })))
      .onConflictDoUpdate({
        target: teams.name,
        set: { budgetUsd: sql`excluded."budget_usd"` },
      })
      .returning({ id: teams.id, name: teams.name });

    const teamIds = new Map<string, string>(
      teamRows.map((row) => [row.name, row.id] as const),
    );
    const researchTeamId = teamIds.get('research');
    if (researchTeamId === undefined) {
      throw new Error('seed: team "research" was not returned by the upsert');
    }

    /* ---------------------------------------------------------------- users */
    const userSeed: ReadonlyArray<{
      email: string;
      name: string;
      role: UserRole;
      teamId: string | null;
    }> = [
      { email: ADMIN_EMAIL, name: 'OMNITRIX Admin', role: 'admin', teamId: null },
      { email: 'ops@omnitrix.local', name: 'Operations', role: 'viewer', teamId: null },
      { email: 'dev@omnitrix.local', name: 'Platform Engineer', role: 'developer', teamId: researchTeamId },
    ];

    const userRows = await db
      .insert(users)
      .values(userSeed.map((user) => ({ ...user, passwordHash })))
      .onConflictDoUpdate({
        target: users.email,
        set: {
          name: sql`excluded."name"`,
          role: sql`excluded."role"`,
          teamId: sql`excluded."team_id"`,
          // Deliberately NOT password_hash and NOT is_active: re-seeding must
          // never reset a changed password nor silently re-enable an account
          // an administrator has disabled.
        },
      })
      .returning({ id: users.id, email: users.email });

    /* --------------------------------------------------------------- models */
    const modelRows = await db
      .insert(models)
      .values(
        MODEL_SEED.map((model) => ({
          name: model.name,
          upstreamModel: model.upstreamModel,
          provider: model.provider,
          sizeGb: model.sizeGb,
          ctx: model.ctx,
          residency: model.residency,
          status: model.status,
        })),
      )
      .onConflictDoUpdate({
        target: models.name,
        set: {
          upstreamModel: sql`excluded."upstream_model"`,
          provider: sql`excluded."provider"`,
          sizeGb: sql`excluded."size_gb"`,
          ctx: sql`excluded."ctx"`,
          residency: sql`excluded."residency"`,
          status: sql`excluded."status"`,
        },
      })
      .returning({ id: models.id, name: models.name });

    /* ---------------------------------------------------------------- nodes */
    // last_seen is intentionally left alone: the collector owns it and a seed
    // must not fabricate a heartbeat.
    const nodeRows = await db
      .insert(nodes)
      .values(
        NODE_SEED.map((node) => ({
          id: node.id,
          host: node.host,
          role: node.role,
          ip: node.ip,
          residency: node.residency,
          meta: node.meta,
        })),
      )
      .onConflictDoUpdate({
        target: nodes.id,
        set: {
          host: sql`excluded."host"`,
          role: sql`excluded."role"`,
          ip: sql`excluded."ip"`,
          residency: sql`excluded."residency"`,
          meta: sql`excluded."meta"`,
        },
      })
      .returning({ id: nodes.id });

    /* ---------------------------------------------------------------- audit */
    // Appended on every run — audit_events is append-only, so a second seed
    // leaves the first run's rows untouched and adds a new set.
    const auditRows: NewAuditEvent[] = [
      {
        actor: 'seed',
        action: 'seed.run',
        object: 'omnitrix_platform',
        result: 'ok',
        ip: '127.0.0.1',
        detail: {
          source: 'db/seed.ts',
          password_source: usingDefaultPassword ? 'default' : 'env',
          teams: teamRows.map((row) => row.name),
          models: modelRows.map((row) => row.name),
          nodes: nodeRows.map((row) => row.id),
          users: userRows.map((row) => row.email),
        },
      },
      {
        actor: 'seed',
        action: 'seed.teams.upsert',
        object: 'platform,research',
        result: 'ok',
        ip: '127.0.0.1',
        detail: { count: teamRows.length },
      },
      {
        actor: 'seed',
        action: 'seed.models.upsert',
        object: 'model catalog',
        result: 'ok',
        ip: '127.0.0.1',
        detail: {
          count: modelRows.length,
          external: MODEL_SEED.filter((model) => model.residency === 'external').map((model) => model.name),
        },
      },
      {
        actor: 'seed',
        action: 'seed.nodes.upsert',
        object: 'cluster',
        result: 'ok',
        ip: '127.0.0.1',
        detail: { count: nodeRows.length, roles: NODE_SEED.map((node) => `${node.id}:${node.role}`) },
      },
      {
        actor: 'seed',
        action: 'seed.users.upsert',
        object: 'identity',
        result: 'ok',
        ip: '127.0.0.1',
        detail: { count: userRows.length, admin: ADMIN_EMAIL },
      },
    ];

    await db.insert(auditEvents).values(auditRows);

    /* -------------------------------------------------------------- report */
    console.log(`  teams   ${teamRows.length}`);
    console.log(`  models  ${modelRows.length}`);
    console.log(`  nodes   ${nodeRows.length}`);
    console.log(`  users   ${userRows.length}`);
    console.log(`  audit   ${auditRows.length} event(s) appended`);
    console.log(`  admin   ${ADMIN_EMAIL}`);
    if (usingDefaultPassword) {
      console.warn(
        '  WARNING default seed password in use — set SEED_ADMIN_PASSWORD before seeding a non-local environment.',
      );
    }
    console.log('Seed complete. Re-running is safe; an existing password is never overwritten.');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('does not exist') || message.includes('relation')) {
      console.error('\nSeed failed: schema missing or incomplete. Run `npm run db:migrate` first.');
    }
    throw error;
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
