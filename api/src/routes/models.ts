/**
 * /api/models — the platform's model catalogue.
 *
 * Postgres is the source of truth for provider/residency/ctx/size (the fields the
 * UI sorts and the deploy preflight needs). External models are mirrored into
 * LiteLLM at creation time; the upstream `api_key` is forwarded to LiteLLM and
 * never written to the platform database.
 */

import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';

import { requirePermission } from '../auth/rbac.js';
import { deleteModel, listModels, modelInfo, newModel } from '../clients/litellm.js';
import { db, models } from '../db.js';
import { auditFailure, auditMutation } from '../lib/audit.js';
import { ApiError, UpstreamError, asNullableNumber, asNullableString, asString, errorMessage } from '../lib/errors.js';

export interface ModelSummary {
  readonly id: string;
  readonly name: string;
  readonly provider: 'local' | 'external';
  readonly size_gb?: number;
  readonly ctx: number;
  readonly residency: 'local' | 'external';
  readonly status: 'ok' | 'degraded';
}

const createSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['name', 'provider'],
  properties: {
    name: { type: 'string', minLength: 1, maxLength: 120, pattern: '^[A-Za-z0-9._:/-]+$' },
    provider: { type: 'string', enum: ['local', 'external'] },
    residency: { type: 'string', enum: ['local', 'external'] },
    upstream_model: { type: 'string', minLength: 1, maxLength: 200 },
    api_base: { type: 'string', maxLength: 500 },
    api_key: { type: 'string', maxLength: 500 },
    ctx: { type: 'integer', minimum: 128, maximum: 10_000_000 },
    size_gb: { type: 'number', minimum: 0, maximum: 10_000 },
    status: { type: 'string', enum: ['ok', 'degraded'] },
  },
} as const;

interface CreateBody {
  name: string;
  provider: 'local' | 'external';
  residency?: 'local' | 'external';
  upstream_model?: string;
  api_base?: string;
  api_key?: string;
  ctx?: number;
  size_gb?: number;
  status?: 'ok' | 'degraded';
}

function toSummary(row: {
  id: unknown;
  name: unknown;
  provider: unknown;
  sizeGb: unknown;
  ctx: unknown;
  residency: unknown;
  status: unknown;
}): ModelSummary {
  const provider = asString(row.provider) === 'external' ? 'external' : 'local';
  const residency = asString(row.residency) === 'external' ? 'external' : 'local';
  const size = asNullableNumber(row.sizeGb);
  const status = asString(row.status, 'ok') === 'degraded' ? 'degraded' : 'ok';

  return {
    id: String(row.id),
    name: asString(row.name),
    provider,
    ...(size === null ? {} : { size_gb: size }),
    ctx: asNullableNumber(row.ctx) ?? 0,
    residency,
    status,
  };
}

/**
 * LiteLLM names models with a provider prefix (`openai/qwen4`) while /v1/models
 * exposes the bare id (`qwen4`). Compare on the final path segment so a delete
 * finds the right catalogue entry either way.
 */
function modelNamesMatch(candidate: string, target: string): boolean {
  const tail = (value: string): string => {
    const parts = value.trim().split('/');
    return (parts[parts.length - 1] ?? value).toLowerCase();
  };
  return candidate === target || tail(candidate) === tail(target);
}

export default async function modelRoutes(app: FastifyInstance): Promise<void> {
  app.get('/', { preHandler: requirePermission('models:read') }, async (_request, reply) => {
    const rows = await db
      .select({
        id: models.id,
        name: models.name,
        provider: models.provider,
        sizeGb: models.sizeGb,
        ctx: models.ctx,
        residency: models.residency,
        status: models.status,
      })
      .from(models);

    const summaries = rows.map(toSummary);

    // The table only knows what an operator registered here. Ask the gateway what
    // it is ACTUALLY serving and surface anything missing — otherwise the
    // dashboard silently hides models that exist (qwen4 was live on the gateway
    // while this list showed only seed rows), and nobody can tell why the
    // gateway's own API "doesn't appear".
    const known = new Set(summaries.map((m) => m.name));
    try {
      const served = await listModels();
      for (const model of served) {
        const id = asString((model as { id?: unknown }).id);
        if (id === '' || known.has(id)) continue;
        summaries.push({
          id: `litellm:${id}`,
          name: id,
          provider: 'local',
          ctx: 0,
          residency: 'local',
          status: 'ok',
        });
        known.add(id);
      }
    } catch {
      // Gateway unreachable: keep the DB view instead of failing the page.
    }

    return reply.send(summaries.sort((a, b) => a.name.localeCompare(b.name)));
  });

  app.post<{ Body: CreateBody }>(
    '/',
    { schema: { body: createSchema }, preHandler: requirePermission('models:write') },
    async (request, reply) => {
      const body = request.body;
      const name = body.name.trim();
      const provider = body.provider;
      const residency = body.residency ?? (provider === 'external' ? 'external' : 'local');

      const existing = await db
        .select({ id: models.id })
        .from(models)
        .where(eq(models.name, name))
        .limit(1);
      if (existing.length > 0) throw ApiError.conflict(`Model "${name}" already exists`);

      if (provider === 'external') {
        if (body.api_base === undefined || body.api_base === '') {
          throw ApiError.badRequest('api_base is required for an external model');
        }
        if (body.api_key === undefined || body.api_key === '') {
          throw ApiError.badRequest('api_key is required for an external model');
        }
      }

      let litellmId: string | null = null;
      if (provider === 'external') {
        try {
          const created = await newModel({
            model_name: name,
            litellm_params: {
              model: body.upstream_model ?? name,
              api_base: body.api_base,
              api_key: body.api_key,
            },
            model_info: {
              provider,
              residency,
              ...(body.ctx === undefined ? {} : { max_input_tokens: body.ctx }),
            },
          });
          litellmId = created.litellm_id;
        } catch (err) {
          await auditFailure(request, 'model.create', `model:${name}`, { error: errorMessage(err) });
          throw err;
        }
      }

      try {
        const inserted = await db
          .insert(models)
          .values({
            name,
            upstreamModel: body.upstream_model ?? name,
            provider,
            sizeGb: body.size_gb === undefined ? null : String(body.size_gb),
            ctx: body.ctx ?? 0,
            residency,
            status: body.status ?? 'ok',
          })
          .returning({
            id: models.id,
            name: models.name,
            provider: models.provider,
            sizeGb: models.sizeGb,
            ctx: models.ctx,
            residency: models.residency,
            status: models.status,
          });

        const row = inserted[0];
        if (row === undefined) throw new UpstreamError('database', 'Insert returned no row');

        await auditMutation(request, 'model.create', `model:${name}`, {
          provider,
          residency,
          litellm_id: litellmId,
          upstream: body.upstream_model ?? name,
        });

        return reply.code(201).send(toSummary(row));
      } catch (err) {
        // Keep LiteLLM and Postgres consistent if the insert lost a race.
        if (litellmId !== null) {
          try {
            await deleteModel(litellmId);
          } catch {
            /* the audit row below is the record of the orphan */
          }
        }
        await auditFailure(request, 'model.create', `model:${name}`, { error: errorMessage(err) });
        throw err;
      }
    },
  );

  app.delete<{ Params: { id: string } }>(
    '/:id',
    { preHandler: requirePermission('models:write') },
    async (request, reply) => {
      const rows = await db
        .select({
          id: models.id,
          name: models.name,
          upstreamModel: models.upstreamModel,
          provider: models.provider,
        })
        .from(models)
        .where(eq(models.id, request.params.id))
        .limit(1);
      const row = rows[0];
      if (row === undefined) throw ApiError.notFound(`Unknown model "${request.params.id}"`);

      const name = asString(row.name);
      const upstream = asNullableString(row.upstreamModel) ?? name;

      // Only touch LiteLLM when it actually knows about this model. If the proxy
      // is unreachable we refuse the delete rather than leaving a dangling model.
      let catalogue: Awaited<ReturnType<typeof modelInfo>>;
      try {
        catalogue = await modelInfo();
      } catch (err) {
        await auditFailure(request, 'model.delete', `model:${name}`, { error: errorMessage(err) });
        throw new UpstreamError(
          'litellm',
          `Cannot verify LiteLLM state, refusing to delete "${name}": ${errorMessage(err)}`,
        );
      }

      const match = catalogue.find((entry) => modelNamesMatch(entry.model_name, upstream) || modelNamesMatch(entry.model_name, name));
      if (match?.litellm_id) {
        try {
          await deleteModel(match.litellm_id);
        } catch (err) {
          await auditFailure(request, 'model.delete', `model:${name}`, {
            error: errorMessage(err),
            litellm_id: match.litellm_id,
          });
          throw err;
        }
      }

      await db.delete(models).where(eq(models.id, request.params.id));
      await auditMutation(request, 'model.delete', `model:${name}`, {
        litellm_id: match?.litellm_id ?? null,
        upstream,
      });

      return reply.code(204).send();
    },
  );
}
