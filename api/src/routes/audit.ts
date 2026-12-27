/**
 * /api/audit — the append-only audit trail.
 *
 * Read and export only. Nothing in this API updates or deletes audit rows;
 * `lib/audit.ts` exposes an INSERT helper and nothing else.
 */

import { desc } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';

import { requirePermission } from '../auth/rbac.js';
import { db, auditEvents } from '../db.js';
import { asNullableString, asString } from '../lib/errors.js';

export interface AuditEvent {
  readonly id: string;
  readonly at: string;
  readonly actor: string;
  readonly action: string;
  readonly object: string;
  readonly result: 'ok' | 'fail';
  readonly ip: string;
  readonly detail?: unknown;
}

const listSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    limit: { type: 'integer', minimum: 1, maximum: 500, default: 50 },
  },
} as const;

interface ListQuery {
  limit: number;
}

const EXPORT_LIMIT = 10_000;

function toEvent(row: {
  id: unknown;
  at: unknown;
  actor: unknown;
  action: unknown;
  object: unknown;
  result: unknown;
  ip: unknown;
  detail: unknown;
}): AuditEvent {
  const at = row.at instanceof Date ? row.at.toISOString() : new Date(asString(row.at)).toISOString();
  const result = asString(row.result, 'ok') === 'fail' ? 'fail' : 'ok';
  const detail = row.detail;
  return {
    id: String(row.id),
    at,
    actor: asString(row.actor, 'unknown'),
    action: asString(row.action),
    object: asString(row.object),
    result,
    ip: asNullableString(row.ip) ?? '',
    ...(detail === null || detail === undefined ? {} : { detail }),
  };
}

const AUDIT_COLUMNS = {
  id: auditEvents.id,
  at: auditEvents.at,
  actor: auditEvents.actor,
  action: auditEvents.action,
  object: auditEvents.object,
  result: auditEvents.result,
  ip: auditEvents.ip,
  detail: auditEvents.detail,
} as const;

export default async function auditRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Querystring: ListQuery }>(
    '/',
    { schema: { querystring: listSchema }, preHandler: requirePermission('audit:read') },
    async (request, reply) => {
      const rows = await db
        .select(AUDIT_COLUMNS)
        .from(auditEvents)
        .orderBy(desc(auditEvents.id))
        .limit(request.query.limit);

      return reply.send(rows.map(toEvent));
    },
  );

  app.get('/export', { preHandler: requirePermission('audit:read') }, async (_request, reply) => {
    const rows = await db
      .select(AUDIT_COLUMNS)
      .from(auditEvents)
      .orderBy(desc(auditEvents.id))
      .limit(EXPORT_LIMIT);

    const body = rows.map((row) => JSON.stringify(toEvent(row))).join('\n');
    const stamp = new Date().toISOString().slice(0, 10);

    return reply
      .header('content-type', 'text/plain; charset=utf-8')
      .header('content-disposition', `attachment; filename="omnitrix-audit-${stamp}.jsonl"`)
      .send(body === '' ? '' : `${body}\n`);
  });
}
