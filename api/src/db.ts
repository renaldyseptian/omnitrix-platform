/**
 * Database hub.
 *
 * This is the ONLY module that imports the Drizzle schema. The schema itself is
 * owned by the DB agent and lives at `platform/db/schema.ts` (see STACK-PLAN §5);
 * we import it, never edit it.
 *
 * If the schema is ever relocated to `platform/api/db/schema.ts`, change the one
 * import specifier below and nothing else in this package.
 */

import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';

import * as schemaModule from '../../db/schema.js';
import { getConfig } from './config.js';
import { errorMessage } from './lib/errors.js';

const {
  users,
  teams,
  refreshTokens,
  models,
  nodes,
  deployments,
  apiKeys,
  auditEvents,
  spendRollup,
} = schemaModule;

export {
  users,
  teams,
  refreshTokens,
  models,
  nodes,
  deployments,
  apiKeys,
  auditEvents,
  spendRollup,
};

export const schema = schemaModule;

const config = getConfig();

export const pool = new Pool({
  connectionString: config.databaseUrl,
  max: config.dbPoolMax,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
  application_name: 'omnitrix-api',
});

// A broken idle connection must never take the process down.
pool.on('error', (err: Error) => {
  // eslint-disable-next-line no-console -- pool has no logger handle
  console.error('[db] idle client error:', err.message);
});

export const db = drizzle(pool, { schema: schemaModule });

export interface HealthCheck {
  readonly ok: boolean;
  readonly detail: string;
}

/** Cheap liveness probe used by GET /api/health. */
export async function checkDb(): Promise<HealthCheck> {
  try {
    const result = await pool.query('select 1 as ok');
    return { ok: result.rowCount === 1, detail: `${pool.totalCount} pooled connection(s)` };
  } catch (err) {
    return { ok: false, detail: errorMessage(err) };
  }
}

export async function closeDb(): Promise<void> {
  await pool.end();
}

/** Raw scalar query helper (counts, aggregates) — returns numbers, not strings. */
export async function scalar(query: ReturnType<typeof sql>): Promise<number> {
  const result = await db.execute(query);
  const rows = (result as unknown as { rows?: unknown[] }).rows ?? [];
  const first = rows[0];
  if (typeof first !== 'object' || first === null) return 0;
  const value = Object.values(first as Record<string, unknown>)[0];
  return typeof value === 'number' ? value : Number(value ?? 0);
}
