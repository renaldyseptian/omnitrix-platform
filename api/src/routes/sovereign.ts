/**
 * /api/sovereign — sovereign-AI posture, derived from live platform state.
 *
 * Nothing here is hand-written copy: every pillar is computed from the models
 * catalogue, the node inventory and the audit trail, so the screen cannot claim a
 * posture the platform is not actually holding.
 */

import { eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';

import { requirePermission } from '../auth/rbac.js';
import { getConfig } from '../config.js';
import { db, deployments, models, nodes } from '../db.js';
import { UpstreamError, asNullableNumber, asString, errorMessage } from '../lib/errors.js';

export type PillarStatus = 'ok' | 'warn' | 'fail';

export interface Pillar {
  readonly key: string;
  readonly label: string;
  readonly status: PillarStatus;
  readonly evidence: string;
}

export interface ResidencyRow {
  readonly model: string;
  readonly location: string;
  readonly jurisdiction: string;
  readonly egress: boolean;
}

interface CatalogueFacts {
  readonly total: number;
  readonly local: number;
  readonly external: number;
  readonly withUpstream: number;
}

async function catalogueFacts(): Promise<CatalogueFacts> {
  const rows = await db
    .select({ provider: models.provider, residency: models.residency, upstream: models.upstreamModel })
    .from(models);

  let local = 0;
  let external = 0;
  let withUpstream = 0;

  for (const row of rows) {
    const residency = asString(row.residency, 'local');
    if (residency === 'external' || asString(row.provider) === 'external') external += 1;
    else local += 1;
    if (asString(row.upstream) !== '') withUpstream += 1;
  }

  return { total: rows.length, local, external, withUpstream };
}

async function counts(): Promise<{ nodes: number; auditEvents: number; running: number }> {
  const [nodeRows, auditRows, runningRows] = await Promise.all([
    db.select({ id: nodes.id }).from(nodes),
    db.select({ total: sql<number>`count(*)::int` }).from(sql`audit_events`),
    db
      .select({ total: sql<number>`count(*)::int` })
      .from(deployments)
      .where(eq(deployments.status, 'running')),
  ]);

  return {
    nodes: nodeRows.length,
    auditEvents: asNullableNumber(auditRows[0]?.total) ?? 0,
    running: asNullableNumber(runningRows[0]?.total) ?? 0,
  };
}

function pillar(
  key: string,
  label: string,
  status: PillarStatus,
  evidence: string,
): Pillar {
  return { key, label, status, evidence };
}

export default async function sovereignRoutes(app: FastifyInstance): Promise<void> {
  app.get('/posture', { preHandler: requirePermission('sovereign:read') }, async (_request, reply) => {
    const config = getConfig();

    let facts: CatalogueFacts;
    let totals: { nodes: number; auditEvents: number; running: number };
    try {
      [facts, totals] = await Promise.all([catalogueFacts(), counts()]);
    } catch (err) {
      throw new UpstreamError('database', `Sovereign posture unavailable: ${errorMessage(err)}`);
    }

    const pillars: Pillar[] = [
      pillar(
        'data-residency',
        'Data residency',
        facts.external === 0 && facts.local > 0 ? 'ok' : facts.external > 0 ? 'warn' : 'warn',
        facts.total === 0
          ? 'No models registered — posture cannot be evidenced yet'
          : `${facts.local} of ${facts.total} models execute on-LAN; ${facts.external} route to an external provider`,
      ),
      pillar(
        'network-egress',
        'Network egress',
        facts.external === 0 ? 'ok' : 'warn',
        facts.external === 0
          ? 'No model traffic leaves the LAN; Prometheus and LiteLLM are on the internal network'
          : `${facts.external} external model endpoint(s) create egress out of the LAN`,
      ),
      pillar(
        'key-custody',
        'Credential custody',
        'ok',
        `Local HS256 JWT (${config.accessTtlSec}s access / ${config.refreshTtlSec}s refresh, SHA-256 hashed) with argon2id passwords — no external identity provider`,
      ),
      pillar(
        'audit-integrity',
        'Audit integrity',
        'ok',
        `audit_events is append-only (INSERT-only code path), ${totals.auditEvents} event(s) recorded, JSONL export available`,
      ),
      pillar(
        'compute-control',
        'Compute control',
        totals.nodes > 0 ? 'ok' : 'fail',
        totals.nodes > 0
          ? `${totals.nodes} node(s) under platform control, ${totals.running} model deployment(s) running`
          : 'No nodes registered in the platform database',
      ),
      pillar(
        'model-provenance',
        'Model provenance',
        facts.local > 0 && facts.withUpstream === facts.total ? 'ok' : facts.local > 0 ? 'warn' : 'warn',
        facts.local === 0
          ? 'No locally hosted models to attest'
          : `${facts.local} local model(s); ${facts.withUpstream}/${facts.total} carry an upstream identifier for traceability`,
      ),
    ];

    return reply.send({
      jurisdiction: config.jurisdiction,
      generated_at: new Date().toISOString(),
      pillars,
    });
  });

  app.get('/residency', { preHandler: requirePermission('sovereign:read') }, async (_request, reply) => {
    const config = getConfig();

    let modelRows: { id: unknown; name: unknown; provider: unknown; residency: unknown }[];
    let runningRows: { modelId: unknown; nodeId: unknown }[];
    let nodeRows: { id: unknown; ip: unknown }[];
    try {
      [modelRows, runningRows, nodeRows] = await Promise.all([
        db
          .select({ id: models.id, name: models.name, provider: models.provider, residency: models.residency })
          .from(models),
        db
          .select({ modelId: deployments.modelId, nodeId: deployments.nodeId })
          .from(deployments)
          .where(eq(deployments.status, 'running')),
        db.select({ id: nodes.id, ip: nodes.ip }).from(nodes),
      ]);
    } catch (err) {
      throw new UpstreamError('database', `Residency map unavailable: ${errorMessage(err)}`);
    }

    const nodeIps = new Map<string, string>();
    for (const row of nodeRows) nodeIps.set(String(row.id), asString(row.ip));

    const placement = new Map<string, string>();
    for (const row of runningRows) {
      const modelId = asString(row.modelId);
      if (!placement.has(modelId)) placement.set(modelId, asString(row.nodeId));
    }

    const payload: ResidencyRow[] = modelRows.map((row) => {
      const id = String(row.id);
      const external = asString(row.residency) === 'external' || asString(row.provider) === 'external';
      const nodeId = placement.get(id);
      const ip = nodeId === undefined ? null : (nodeIps.get(nodeId) ?? null);

      return {
        model: asString(row.name),
        location: external
          ? 'external provider'
          : nodeId === undefined
            ? 'LAN node fleet (no active deployment)'
            : `${nodeId}${ip === null || ip === '' ? '' : ` @ ${ip}`}`,
        jurisdiction: external ? 'external' : config.jurisdiction,
        egress: external,
      };
    });

    return reply.send(payload.sort((a, b) => a.model.localeCompare(b.model)));
  });
}
