/**
 * /api/deploy — model deployment orchestration.
 *
 * Flow: preflight → INSERT (status 'queued') → 201 immediately → background task
 * drives LXD and appends to `deployments.log`.
 *
 * SCOPE NOTE: this draft does **not** render cloud-init. The background task
 * creates and starts the instance and records that workload bootstrap (vLLM /
 * llama.cpp, model weights, health check on :port) is still manual. See README
 * "Deploy limitations" before pointing this at a production node.
 */

import { eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';

import { currentUser, requirePermission } from '../auth/rbac.js';
import { createInstance, listInstances, startInstance, waitOperation } from '../clients/lxd.js';
import { getConfig } from '../config.js';
import { db, deployments, models, nodes } from '../db.js';
import { auditFailure, auditMutation } from '../lib/audit.js';
import {
  ApiError,
  UpstreamError,
  asNullableNumber,
  asNullableString,
  asString,
  errorMessage,
} from '../lib/errors.js';
import { collectFleet, collectNode } from './fleet.js';

export interface PreflightResult {
  readonly ok: boolean;
  readonly reasons: string[];
}

const IPV4_PATTERN =
  '^(?:(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])\\.){3}(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])$';

const preflightSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['node', 'model'],
  properties: {
    node: { type: 'string', minLength: 1, maxLength: 64 },
    model: { type: 'string', minLength: 1, maxLength: 200 },
    lan_ip: { type: 'string', maxLength: 45 },
  },
} as const;

const deploySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['node', 'model', 'lan_ip'],
  properties: {
    node: { type: 'string', minLength: 1, maxLength: 64 },
    model: { type: 'string', minLength: 1, maxLength: 200 },
    lan_ip: { type: 'string', pattern: IPV4_PATTERN },
    ctx: { type: 'integer', minimum: 128, maximum: 10_000_000 },
    port: { type: 'integer', minimum: 1, maximum: 65_535 },
    flags: { type: 'string', maxLength: 500 },
  },
} as const;

interface PreflightQuery {
  node: string;
  model: string;
  lan_ip?: string;
}

interface DeployBody {
  node: string;
  model: string;
  lan_ip: string;
  ctx?: number;
  port?: number;
  flags?: string;
}

interface ModelRef {
  readonly id: string;
  readonly name: string;
  readonly sizeGb: number | null;
  readonly ctx: number;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function findModel(ref: string): Promise<ModelRef | null> {
  const columns = {
    id: models.id,
    name: models.name,
    sizeGb: models.sizeGb,
    ctx: models.ctx,
  };

  const byId = UUID_RE.test(ref)
    ? await db.select(columns).from(models).where(eq(models.id, ref)).limit(1)
    : [];
  const row = byId[0] ?? (await db.select(columns).from(models).where(eq(models.name, ref)).limit(1))[0];

  if (row === undefined) return null;
  return {
    id: String(row.id),
    name: asString(row.name),
    sizeGb: asNullableNumber(row.sizeGb),
    ctx: asNullableNumber(row.ctx) ?? 0,
  };
}

/** RAM a model needs on the node: weights + ~2 GiB of runtime overhead. */
const RUNTIME_OVERHEAD_GIB = 2;

export async function runPreflight(
  nodeId: string,
  modelRef: string,
  lanIp?: string,
): Promise<PreflightResult> {
  const reasons: string[] = [];

  let node;
  try {
    node = await collectNode(nodeId);
  } catch (err) {
    return { ok: false, reasons: [`node "${nodeId}" is unknown: ${errorMessage(err)}`] };
  }

  if (node.status === 'offline') {
    reasons.push(`node ${nodeId} is offline (${node.error ?? 'no metrics, LXD unreachable'})`);
  } else if (node.error !== undefined && node.error.includes('lxd')) {
    reasons.push(`node ${nodeId} LXD unreachable: ${node.error}`);
  }

  // deployments.node_id is a foreign key into nodes — fail here with a readable
  // reason instead of letting the INSERT blow up as a 500.
  try {
    const registered = await db
      .select({ id: nodes.id })
      .from(nodes)
      .where(eq(nodes.id, nodeId))
      .limit(1);
    if (registered.length === 0) {
      reasons.push(`node "${nodeId}" has no row in the platform database (nodes table)`);
    }
  } catch (err) {
    reasons.push(`node registry unavailable: ${errorMessage(err)}`);
  }

  let model: ModelRef | null;
  try {
    model = await findModel(modelRef);
  } catch (err) {
    return { ok: false, reasons: [`model lookup failed: ${errorMessage(err)}`] };
  }
  if (model === null) {
    return { ok: false, reasons: [`model "${modelRef}" is not in the catalogue`] };
  }

  if (node.ram_total <= 0) {
    reasons.push(`node ${nodeId} reports no RAM metrics — cannot verify the model fits`);
  } else if (model.sizeGb !== null) {
    const free = Math.max(0, node.ram_total - node.ram_used);
    const needed = model.sizeGb + RUNTIME_OVERHEAD_GIB;
    if (needed > free) {
      reasons.push(
        `model needs ~${needed.toFixed(1)} GiB (${model.sizeGb.toFixed(1)} + ${RUNTIME_OVERHEAD_GIB} overhead) but ${nodeId} has ${free.toFixed(1)} GiB free`,
      );
    }
  } else {
    reasons.push(`model "${model.name}" has no size_gb — fit cannot be verified`);
  }

  if (lanIp !== undefined && lanIp !== '') {
    if (node.ip === lanIp) {
      reasons.push(`${lanIp} is already the management address of ${nodeId}`);
    }

    try {
      const sameIp = await db
        .select({ id: deployments.id })
        .from(deployments)
        .where(sql`${deployments.lanIp} = ${lanIp}::inet and ${deployments.status} in ('queued','preflight','creating','starting','running')`)
        .limit(1);
      if (sameIp.length > 0) reasons.push(`${lanIp} is already reserved by deployment ${String(sameIp[0]?.id)}`);
    } catch {
      /* if the reservation check fails we still validate against live instances */
    }

    try {
      const fleet = await collectFleet();
      for (const candidate of fleet) {
        for (const instance of candidate.instances) {
          if (instance.ip === lanIp) {
            reasons.push(`${lanIp} is already in use by ${candidate.id}/${instance.name}`);
          }
        }
      }
    } catch {
      reasons.push('live instance addresses could not be read, lan_ip not fully verified');
    }
  }

  return { ok: reasons.length === 0, reasons };
}

/* ------------------------------------------------------------------ */
/* background runner                                                   */
/* ------------------------------------------------------------------ */

const running = new Set<string>();

interface DeploymentRow {
  readonly id: string;
  readonly nodeId: string;
  readonly modelId: string;
  readonly lanIp: string | null;
  readonly ctx: number | null;
  readonly port: number | null;
  readonly flags: string | null;
}

async function appendLog(id: string, message: string): Promise<void> {
  const line = { at: new Date().toISOString(), message };
  await db
    .update(deployments)
    .set({ log: sql`coalesce(${deployments.log}, '[]'::jsonb) || ${JSON.stringify([line])}::jsonb` })
    .where(eq(deployments.id, id));
}

async function setStage(
  id: string,
  status: string,
  step: string,
  extra: { finished?: boolean } = {},
): Promise<void> {
  await db
    .update(deployments)
    .set({
      status,
      step,
      ...(extra.finished === true ? { finishedAt: new Date() } : {}),
    })
    .where(eq(deployments.id, id));
}

function instanceName(modelName: string, deploymentId: string): string {
  const slug = modelName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  return `llm-${slug === '' ? 'model' : slug}-${deploymentId.slice(0, 8)}`;
}

async function loadDeployment(id: string): Promise<DeploymentRow | null> {
  const rows = await db
    .select({
      id: deployments.id,
      nodeId: deployments.nodeId,
      modelId: deployments.modelId,
      lanIp: deployments.lanIp,
      ctx: deployments.ctx,
      port: deployments.port,
      flags: deployments.flags,
    })
    .from(deployments)
    .where(eq(deployments.id, id))
    .limit(1);

  const row = rows[0];
  if (row === undefined) return null;
  return {
    id: String(row.id),
    nodeId: asString(row.nodeId),
    modelId: asString(row.modelId),
    lanIp: asNullableString(row.lanIp),
    ctx: asNullableNumber(row.ctx),
    port: asNullableNumber(row.port),
    flags: asNullableString(row.flags),
  };
}

/**
 * The background task. Never throws: every failure is recorded on the row so the
 * UI can show why a deployment stopped.
 */
export async function runDeployment(deploymentId: string): Promise<void> {
  if (running.has(deploymentId)) return;
  running.add(deploymentId);

  try {
    const deployment = await loadDeployment(deploymentId);
    if (deployment === null) return;

    const modelRows = await db
      .select({ name: models.name, sizeGb: models.sizeGb })
      .from(models)
      .where(eq(models.id, deployment.modelId))
      .limit(1);
    const model = modelRows[0];
    if (model === undefined) {
      await appendLog(deploymentId, 'model row disappeared before the job started');
      await setStage(deploymentId, 'failed', 'failed', { finished: true });
      return;
    }

    const modelName = asString(model.name, 'model');
    const sizeGb = asNullableNumber(model.sizeGb);

    await appendLog(deploymentId, `job accepted for ${modelName} on ${deployment.nodeId}`);

    // 1. preflight ---------------------------------------------------
    await setStage(deploymentId, 'preflight', 'preflight');
    await appendLog(deploymentId, 're-running preflight against live node state');

    const node = await collectNode(deployment.nodeId);
    if (node.status === 'offline') {
      await appendLog(deploymentId, `node ${deployment.nodeId} went offline before deploy`);
      await setStage(deploymentId, 'failed', 'preflight', { finished: true });
      return;
    }
    await appendLog(
      deploymentId,
      `preflight ok: ${node.ram_total.toFixed(1)} GiB total, ${(node.ram_total - node.ram_used).toFixed(1)} GiB free`,
    );

    // 2. cloud-init --------------------------------------------------
    await appendLog(
      deploymentId,
      'cloud-init rendering is NOT implemented in this draft — the instance will boot plain and the model server must be configured manually',
    );

    // 3. create ------------------------------------------------------
    await setStage(deploymentId, 'creating', 'create-instance');

    const config = getConfig();
    const name = instanceName(modelName, deploymentId);
    const instanceConfig: Record<string, string> = {
      'user.omnitrix.deployment': deploymentId,
      'user.omnitrix.model': modelName,
      'user.omnitrix.lan-ip': deployment.lanIp ?? '',
      'user.omnitrix.port': String(deployment.port ?? 8000),
    };
    if (sizeGb !== null) instanceConfig['limits.memory'] = `${Math.ceil(sizeGb + RUNTIME_OVERHEAD_GIB)}GiB`;

    await appendLog(deploymentId, `creating instance ${name} from image ${config.lxd.image}`);

    const created = await createInstance(deployment.nodeId, {
      name,
      image: config.lxd.image,
      config: instanceConfig,
      description: `OMNITRIX ${modelName} deployment ${deploymentId}`,
    });

    if (!created.ok) {
      await appendLog(deploymentId, `instance creation failed: ${created.error}`);
      await setStage(deploymentId, 'failed', 'create-instance', { finished: true });
      return;
    }
    await appendLog(deploymentId, `instance ${name} created (${created.transport})`);

    if (!created.value.synchronous && created.value.id !== null) {
      const waited = await waitOperation(deployment.nodeId, created.value.id);
      if (!waited.ok) {
        await appendLog(deploymentId, `operation wait failed: ${waited.error}`);
        await setStage(deploymentId, 'failed', 'create-instance', { finished: true });
        return;
      }
      await appendLog(deploymentId, `LXD operation finished with status ${waited.value.status}`);
    }

    // 4. start -------------------------------------------------------
    await setStage(deploymentId, 'starting', 'start-instance');
    const started = await startInstance(deployment.nodeId, name);
    if (!started.ok) {
      await appendLog(deploymentId, `instance start failed: ${started.error}`);
      await setStage(deploymentId, 'failed', 'start-instance', { finished: true });
      return;
    }
    if (!started.value.synchronous && started.value.id !== null) {
      const waited = await waitOperation(deployment.nodeId, started.value.id);
      if (!waited.ok) await appendLog(deploymentId, `start wait warning: ${waited.error}`);
    }

    // 5. post-config -------------------------------------------------
    await setStage(deploymentId, 'starting', 'post-config');
    await appendLog(
      deploymentId,
      'instance is up; model server bootstrap skipped (no cloud-init). Expected endpoint once configured: ' +
        `${deployment.lanIp ?? 'lan-ip'}:${deployment.port ?? 8000}`,
    );
    await appendLog(
      deploymentId,
      'register this endpoint in LiteLLM (POST /api/models) once the server answers /v1/models',
    );

    await setStage(deploymentId, 'running', 'done', { finished: true });
    await appendLog(deploymentId, 'deployment marked running (instance only — workload not verified)');
  } catch (err) {
    try {
      await appendLog(deploymentId, `unhandled failure: ${errorMessage(err)}`);
      await setStage(deploymentId, 'failed', 'failed', { finished: true });
    } catch {
      /* the row may have been deleted while running */
    }
  } finally {
    running.delete(deploymentId);
  }
}

/* ------------------------------------------------------------------ */
/* routes                                                              */
/* ------------------------------------------------------------------ */

function normaliseLog(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((entry) => {
    if (typeof entry === 'string') return entry;
    if (typeof entry === 'object' && entry !== null) {
      const record = entry as Record<string, unknown>;
      const at = typeof record['at'] === 'string' ? record['at'] : '';
      const message = typeof record['message'] === 'string' ? record['message'] : JSON.stringify(record);
      return at === '' ? message : `${at} ${message}`;
    }
    return String(entry);
  });
}

export default async function deployRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Querystring: PreflightQuery }>(
    '/preflight',
    { schema: { querystring: preflightSchema }, preHandler: requirePermission('deploy:read') },
    async (request, reply) => {
      const { node, model, lan_ip } = request.query;
      return reply.send(await runPreflight(node, model, lan_ip));
    },
  );

  app.post<{ Body: DeployBody }>(
    '/',
    { schema: { body: deploySchema }, preHandler: requirePermission('deploy:write') },
    async (request, reply) => {
      const user = currentUser(request);
      const body = request.body;

      const preflight = await runPreflight(body.node, body.model, body.lan_ip);
      if (!preflight.ok) {
        await auditFailure(request, 'deploy.create', `deploy:${body.model}@${body.node}`, {
          reasons: preflight.reasons,
        });
        throw new ApiError(422, 'unprocessable', 'Preflight failed', preflight.reasons);
      }

      const modelRef = await findModel(body.model);
      if (modelRef === null) throw ApiError.notFound(`Unknown model "${body.model}"`);

      try {
        const inserted = await db
          .insert(deployments)
          .values({
            nodeId: body.node,
            modelId: modelRef.id,
            lanIp: body.lan_ip,
            ctx: body.ctx ?? modelRef.ctx,
            port: body.port ?? 8000,
            flags: body.flags ?? null,
            status: 'queued',
            step: 'queued',
            log: [],
            createdBy: user.id,
          })
          .returning({ id: deployments.id, status: deployments.status });

        const row = inserted[0];
        if (row === undefined) throw new UpstreamError('database', 'Deployment row was not created');

        const deploymentId = String(row.id);

        await auditMutation(request, 'deploy.create', `deployment:${deploymentId}`, {
          node: body.node,
          model: modelRef.name,
          lan_ip: body.lan_ip,
          port: body.port ?? 8000,
          ctx: body.ctx ?? modelRef.ctx,
          flags: body.flags ?? null,
        });

        // Respond first, then drive LXD in the background.
        setImmediate(() => {
          void runDeployment(deploymentId);
        });

        return reply.code(201).send({
          deployment_id: deploymentId,
          status: asString(row.status, 'queued'),
          node: body.node,
          model: modelRef.name,
        });
      } catch (err) {
        await auditFailure(request, 'deploy.create', `deploy:${body.model}@${body.node}`, {
          error: errorMessage(err),
        });
        throw err;
      }
    },
  );

  app.get<{ Params: { id: string } }>(
    '/:id',
    { preHandler: requirePermission('deploy:read') },
    async (request, reply) => {
      const rows = await db
        .select({
          id: deployments.id,
          status: deployments.status,
          step: deployments.step,
          log: deployments.log,
          createdAt: deployments.createdAt,
          nodeId: deployments.nodeId,
          modelId: deployments.modelId,
          lanIp: deployments.lanIp,
          port: deployments.port,
          finishedAt: deployments.finishedAt,
        })
        .from(deployments)
        .where(eq(deployments.id, request.params.id))
        .limit(1);

      const row = rows[0];
      if (row === undefined) throw ApiError.notFound(`Unknown deployment "${request.params.id}"`);

      const createdAt =
        row.createdAt instanceof Date ? row.createdAt.toISOString() : new Date(asString(row.createdAt)).toISOString();
      const finishedAt =
        row.finishedAt instanceof Date ? row.finishedAt.toISOString() : asNullableString(row.finishedAt);

      return reply.send({
        id: String(row.id),
        status: asString(row.status, 'queued'),
        step: asString(row.step, 'queued'),
        log: normaliseLog(row.log),
        created_at: createdAt,
        node: asString(row.nodeId),
        model_id: asString(row.modelId),
        lan_ip: asNullableString(row.lanIp),
        port: asNullableNumber(row.port),
        finished_at: finishedAt,
      });
    },
  );

  // Recent deployments — the deploy screen's history table.
  app.get(
    '/',
    { preHandler: requirePermission('deploy:read') },
    async (_request, reply) => {
      const rows = await db
        .select({
          id: deployments.id,
          status: deployments.status,
          step: deployments.step,
          nodeId: deployments.nodeId,
          modelId: deployments.modelId,
          lanIp: deployments.lanIp,
          port: deployments.port,
          createdAt: deployments.createdAt,
          finishedAt: deployments.finishedAt,
        })
        .from(deployments)
        .orderBy(sql`${deployments.createdAt} desc`)
        .limit(50);

      return reply.send(
        rows.map((row) => ({
          id: String(row.id),
          status: asString(row.status),
          step: asString(row.step),
          node: asString(row.nodeId),
          model_id: asString(row.modelId),
          lan_ip: asNullableString(row.lanIp),
          port: asNullableNumber(row.port),
          created_at:
            row.createdAt instanceof Date
              ? row.createdAt.toISOString()
              : new Date(asString(row.createdAt)).toISOString(),
          finished_at:
            row.finishedAt instanceof Date ? row.finishedAt.toISOString() : asNullableString(row.finishedAt),
        })),
      );
    },
  );

  // Quick reachability probe used by the deploy wizard step 1.
  app.get<{ Params: { node: string } }>(
    '/node/:node',
    { preHandler: requirePermission('deploy:read') },
    async (request, reply) => {
      const outcome = await listInstances(request.params.node);
      return reply.send({
        node: request.params.node,
        reachable: outcome.ok,
        transport: outcome.ok ? outcome.transport : null,
        instances: outcome.ok ? outcome.value.length : 0,
        error: outcome.ok ? null : outcome.error,
      });
    },
  );
}
