/**
 * /api/keys — API key lifecycle, proxied to LiteLLM and mirrored in Postgres.
 *
 * The plaintext key exists only in the POST response (`{key,row}`); we store the
 * LiteLLM token id and the last four characters so the UI can render
 * `sk-…a1b2` without ever holding a usable secret.
 */

import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';

import { canManageKey, currentUser, requirePermission } from '../auth/rbac.js';
import { deleteKey, generateKey, listKeys, updateKey, type LiteLlmKey } from '../clients/litellm.js';
import { db, apiKeys } from '../db.js';
import { auditFailure, auditMutation } from '../lib/audit.js';
import { ApiError, asNullableNumber, asNullableString, asString, asStringArray, errorMessage } from '../lib/errors.js';

export interface KeyRow {
  readonly id: string;
  readonly alias: string;
  readonly key_suffix: string;
  readonly models: string[];
  readonly budget: number | null;
  readonly spend: number;
  readonly rpm: number | null;
  readonly expires_at: string | null;
  readonly status: 'active' | 'blocked' | 'expired';
}

const createSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['alias', 'models'],
  properties: {
    alias: { type: 'string', minLength: 1, maxLength: 120, pattern: '^[A-Za-z0-9._:-]+$' },
    team_id: { type: 'string', maxLength: 64 },
    models: {
      type: 'array',
      minItems: 1,
      maxItems: 200,
      items: { type: 'string', minLength: 1, maxLength: 200 },
    },
    budget: { type: 'number', minimum: 0, maximum: 1_000_000 },
    budget_duration: { type: 'string', maxLength: 20 },
    rpm: { type: 'integer', minimum: 1, maximum: 1_000_000 },
    duration: { type: 'string', maxLength: 20 },
  },
} as const;

interface CreateBody {
  alias: string;
  team_id?: string;
  models: string[];
  budget?: number;
  budget_duration?: string;
  rpm?: number;
  duration?: string;
}

interface DbKeyRow {
  readonly id: unknown;
  readonly alias: unknown;
  readonly litellmKeyId: unknown;
  readonly keySuffix: unknown;
  readonly teamId: unknown;
  readonly models: unknown;
  readonly budgetUsd: unknown;
  readonly rpm: unknown;
  readonly expiresAt: unknown;
  readonly status: unknown;
}

function parseDurationMs(duration: string | undefined): Date | null {
  if (duration === undefined) return null;
  const match = /^(\d+)\s*(s|m|h|d|w)$/i.exec(duration.trim());
  if (match === null) return null;
  const amount = Number(match[1]);
  const unit = (match[2] ?? '').toLowerCase();
  const factor =
    unit === 's' ? 1000 : unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : unit === 'd' ? 86_400_000 : 604_800_000;
  if (!Number.isFinite(amount) || amount <= 0) return null;
  return new Date(Date.now() + amount * factor);
}

function statusOf(litellmKey: LiteLlmKey, dbRow: DbKeyRow | undefined): KeyRow['status'] {
  if (dbRow !== undefined && asString(dbRow.status) === 'blocked') return 'blocked';
  if (litellmKey.blocked) return 'blocked';
  if (litellmKey.expires_at !== null && Date.parse(litellmKey.expires_at) <= Date.now()) return 'expired';
  return 'active';
}

function mergeKey(litellmKey: LiteLlmKey, dbRow: DbKeyRow | undefined): KeyRow {
  const dbBudget = dbRow === undefined ? null : asNullableNumber(dbRow.budgetUsd);
  const dbRpm = dbRow === undefined ? null : asNullableNumber(dbRow.rpm);
  const dbModels = dbRow === undefined ? [] : asStringArray(dbRow.models);

  return {
    id: litellmKey.id,
    alias: litellmKey.alias !== '' ? litellmKey.alias : asString(dbRow?.alias, `key-${litellmKey.key_suffix}`),
    key_suffix: litellmKey.key_suffix,
    models: litellmKey.models.length > 0 ? litellmKey.models : dbModels,
    budget: litellmKey.budget ?? dbBudget,
    spend: litellmKey.spend,
    rpm: litellmKey.rpm ?? dbRpm,
    expires_at: litellmKey.expires_at,
    status: statusOf(litellmKey, dbRow),
  };
}

async function loadDbKeys(): Promise<Map<string, DbKeyRow>> {
  const rows = await db
    .select({
      id: apiKeys.id,
      alias: apiKeys.alias,
      litellmKeyId: apiKeys.litellmKeyId,
      keySuffix: apiKeys.keySuffix,
      teamId: apiKeys.teamId,
      models: apiKeys.models,
      budgetUsd: apiKeys.budgetUsd,
      rpm: apiKeys.rpm,
      expiresAt: apiKeys.expiresAt,
      status: apiKeys.status,
    })
    .from(apiKeys);

  const map = new Map<string, DbKeyRow>();
  for (const row of rows) {
    const keyId = asNullableString(row.litellmKeyId);
    if (keyId !== null) map.set(keyId, row);
  }
  return map;
}

/** Developer keys are team-scoped; admins and operators see everything. */
function visibleTo(role: string, userTeam: string | null, dbRow: DbKeyRow | undefined): boolean {
  if (role !== 'developer') return true;
  if (userTeam === null) return false;
  return dbRow !== undefined && asNullableString(dbRow.teamId) === userTeam;
}

export default async function keyRoutes(app: FastifyInstance): Promise<void> {
  app.get('/', { preHandler: requirePermission('keys:read') }, async (request, reply) => {
    const user = currentUser(request);
    const [remote, dbRows] = await Promise.all([listKeys(), loadDbKeys()]);

    const merged = remote
      .map((key) => mergeKey(key, dbRows.get(key.id)))
      .filter((key) => visibleTo(user.role, user.teamId, dbRows.get(key.id)))
      .sort((a, b) => a.alias.localeCompare(b.alias));

    return reply.send(merged);
  });

  app.post<{ Body: CreateBody }>(
    '/',
    { schema: { body: createSchema }, preHandler: requirePermission('keys:write') },
    async (request, reply) => {
      const user = currentUser(request);
      const body = request.body;

      let teamId = body.team_id ?? null;
      if (user.role === 'developer') {
        if (teamId !== null && teamId !== user.teamId) {
          throw ApiError.forbidden('Developers can only issue keys for their own team');
        }
        teamId = user.teamId;
        if (teamId === null) {
          throw ApiError.forbidden('Developers must belong to a team before issuing keys');
        }
      }

      const alias = body.alias.trim();
      const expiresAt = parseDurationMs(body.duration);

      let generated: Awaited<ReturnType<typeof generateKey>>;
      try {
        generated = await generateKey({
          alias,
          models: body.models,
          teamId,
          budget: body.budget ?? null,
          budgetDuration: body.budget_duration ?? null,
          rpm: body.rpm ?? null,
          duration: body.duration ?? null,
        });
      } catch (err) {
        await auditFailure(request, 'key.create', `key:${alias}`, { error: errorMessage(err) });
        throw err;
      }

      try {
        const inserted = await db
          .insert(apiKeys)
          .values({
            alias,
            litellmKeyId: generated.id,
            keySuffix: generated.key_suffix,
            teamId,
            models: body.models,
            budgetUsd: body.budget === undefined ? null : String(body.budget),
            rpm: body.rpm ?? null,
            expiresAt,
            status: 'active',
          })
          .returning({ id: apiKeys.id });

        const row = inserted[0];
        if (row === undefined) throw new ApiError(500, 'internal', 'Key row was not created');

        await auditMutation(request, 'key.create', `key:${alias}`, {
          key_id: generated.id,
          key_suffix: generated.key_suffix,
          models: body.models,
          team_id: teamId,
          budget: body.budget ?? null,
          rpm: body.rpm ?? null,
          duration: body.duration ?? null,
        });

        return reply.code(201).send({
          key: generated.key,
          row: {
            id: generated.id,
            alias: generated.alias,
            key_suffix: generated.key_suffix,
            models: body.models,
            budget: body.budget ?? null,
            spend: 0,
            rpm: body.rpm ?? null,
            expires_at: expiresAt === null ? null : expiresAt.toISOString(),
            status: 'active' satisfies KeyRow['status'],
          },
        });
      } catch (err) {
        // Never leave a live key in LiteLLM that the platform does not track.
        try {
          await deleteKey(generated.id);
        } catch {
          /* surfaced through the audit failure below */
        }
        await auditFailure(request, 'key.create', `key:${alias}`, {
          error: errorMessage(err),
          rolled_back: true,
        });
        throw err;
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    '/:id/block',
    { preHandler: requirePermission('keys:write') },
    async (request, reply) => {
      const user = currentUser(request);
      const keyId = request.params.id;
      const dbRows = await loadDbKeys();
      const dbRow = dbRows.get(keyId);

      if (!canManageKey(user, dbRow === undefined ? null : asNullableString(dbRow.teamId))) {
        throw ApiError.forbidden('This key belongs to another team');
      }

      try {
        await updateKey({ key: keyId, blocked: true });
      } catch (err) {
        await auditFailure(request, 'key.block', `key:${keyId}`, { error: errorMessage(err) });
        throw err;
      }

      if (dbRow !== undefined) {
        await db.update(apiKeys).set({ status: 'blocked' }).where(eq(apiKeys.id, String(dbRow.id)));
      }

      await auditMutation(request, 'key.block', `key:${keyId}`, {
        alias: dbRow === undefined ? null : asString(dbRow.alias),
      });

      return reply.send({ ok: true, id: keyId, status: 'blocked' });
    },
  );

  app.delete<{ Params: { id: string } }>(
    '/:id',
    { preHandler: requirePermission('keys:write') },
    async (request, reply) => {
      const user = currentUser(request);
      const keyId = request.params.id;
      const dbRows = await loadDbKeys();
      const dbRow = dbRows.get(keyId);

      if (!canManageKey(user, dbRow === undefined ? null : asNullableString(dbRow.teamId))) {
        throw ApiError.forbidden('This key belongs to another team');
      }

      try {
        await deleteKey(keyId);
      } catch (err) {
        await auditFailure(request, 'key.delete', `key:${keyId}`, { error: errorMessage(err) });
        throw err;
      }

      if (dbRow !== undefined) {
        await db.delete(apiKeys).where(eq(apiKeys.id, String(dbRow.id)));
      }

      await auditMutation(request, 'key.delete', `key:${keyId}`, {
        alias: dbRow === undefined ? null : asString(dbRow.alias),
      });

      return reply.code(204).send();
    },
  );
}
