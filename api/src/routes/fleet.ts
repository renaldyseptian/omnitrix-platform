/**
 * /api/fleet — one row per node, stitched from three sources:
 *
 *   Postgres  → identity (id, host, role, ip, residency, meta.model)
 *   LXD       → instances (mTLS for node1-3, ssh for node4)
 *   Prometheus→ cpu / ram / gpu / storage / power
 *
 * Units are fixed: ram/GPU/storage in GiB, power in W, cpu as 0-100.
 * A node whose LXD or metrics source fails is still returned, with status
 * 'warn' or 'offline' and an `error` string — the grid never loses a node
 * because one backend blinked.
 */

import type { FastifyInstance } from 'fastify';

import { requirePermission } from '../auth/rbac.js';
import { findNode, listInstances, nodeIds, type LxdInstance } from '../clients/lxd.js';
import { instantByLabel } from '../clients/prometheus.js';
import { getConfig } from '../config.js';
import { db, nodes } from '../db.js';
import { auditMutation } from '../lib/audit.js';
import { ApiError, asNullableString, asRecord, asString, errorMessage } from '../lib/errors.js';

export type NodeStatus = 'ok' | 'warn' | 'crit' | 'offline';

export interface NodeInstance {
  readonly name: string;
  readonly status: string;
  readonly ip: string | null;
}

export interface FleetNode {
  readonly id: string;
  readonly host: string;
  readonly role: 'control' | 'worker';
  readonly ip: string;
  readonly cpu_pct: number;
  readonly ram_used: number;
  readonly ram_total: number;
  readonly gpu_used: number;
  readonly gpu_total: number;
  readonly power_w: number;
  readonly storage_used: number;
  readonly storage_total: number;
  readonly model: string | null;
  readonly status: NodeStatus;
  readonly residency: 'local' | 'external';
  readonly instances: NodeInstance[];
  /** Present only when a source failed for this node. */
  readonly error?: string;
}

interface NodeRecord {
  readonly id: string;
  readonly host: string;
  readonly role: string;
  readonly ip: string | null;
  readonly residency: string;
  readonly meta: unknown;
}

const METRIC_QUERIES = {
  cpu: '100 - (avg by (node) (rate(node_cpu_seconds_total{mode="idle"}[2m])) * 100)',
  ramTotal: 'node_memory_MemTotal_bytes',
  ramAvailable: 'node_memory_MemAvailable_bytes',
  gpuUsed: 'node_drm_memory_gtt_used_bytes',
  gpuTotal: 'node_drm_memory_gtt_size_bytes',
  gpuBusy: 'node_drm_gpu_busy_percent',
  storageTotal: 'node_filesystem_size_bytes{fstype!~"tmpfs|overlay|squashfs",mountpoint="/"}',
  storageAvailable: 'node_filesystem_avail_bytes{fstype!~"tmpfs|overlay|squashfs",mountpoint="/"}',
  power: 'sum by (node) (node_hwmon_power_average_watt)',
} as const;

const GIB = 1024 ** 3;
const FLEET_CACHE_TTL_MS = 5_000;

let fleetCache: { at: number; nodes: FleetNode[] } | null = null;

function gib(bytes: number | null | undefined): number {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return 0;
  return Math.round((bytes / GIB) * 100) / 100;
}

function pct(value: number | null | undefined): number {
  if (value === null || value === undefined || !Number.isFinite(value)) return 0;
  return Math.round(value * 10) / 10;
}

async function safeMetric(query: string): Promise<{ map: Map<string, number>; ok: boolean }> {
  try {
    return { map: await instantByLabel(query, 'node'), ok: true };
  } catch {
    return { map: new Map<string, number>(), ok: false };
  }
}

async function loadNodeRecords(): Promise<{ records: NodeRecord[]; dbError: string | null }> {
  try {
    const rows = await db
      .select({
        id: nodes.id,
        host: nodes.host,
        role: nodes.role,
        ip: nodes.ip,
        residency: nodes.residency,
        meta: nodes.meta,
      })
      .from(nodes);

    if (rows.length > 0) {
      return {
        records: rows.map((row) => ({
          id: String(row.id),
          host: asString(row.host),
          role: asString(row.role, 'worker'),
          ip: asNullableString(row.ip),
          residency: asString(row.residency, 'local'),
          meta: row.meta,
        })),
        dbError: null,
      };
    }
    return { records: [], dbError: null };
  } catch (err) {
    // Metrics + LXD can still describe the fleet when Postgres is down.
    return { records: [], dbError: errorMessage(err) };
  }
}

/** Fallback identity from config when the nodes table is empty or unreachable. */
function configRecords(): NodeRecord[] {
  const config = getConfig();
  return config.lxd.nodes.map((node) => {
    let host = node.id;
    try {
      host = new URL(node.url).hostname;
    } catch {
      /* keep node id */
    }
    return {
      id: node.id,
      host,
      role: node.id === 'node1' ? 'control' : 'worker',
      ip: host,
      residency: 'local',
      meta: {},
    };
  });
}

function deriveModel(record: NodeRecord, instances: readonly LxdInstance[]): string | null {
  const meta = asRecord(record.meta);
  const fromMeta = asNullableString(meta['model']);
  if (fromMeta !== null) return fromMeta;

  const running = instances.filter((instance) => instance.status.toLowerCase() === 'running');
  for (const instance of running) {
    const match = /^(?:llm|mdl|model|vllm)[-_](.+)$/i.exec(instance.name);
    if (match?.[1] !== undefined) return match[1];
  }
  return running[0]?.name ?? null;
}

function classify(
  reachable: boolean,
  hasMetrics: boolean,
  ramPct: number,
  gpuPct: number,
): NodeStatus {
  if (!reachable && !hasMetrics) return 'offline';
  if (!reachable || !hasMetrics) return 'warn';
  if (ramPct >= 92 || gpuPct >= 95) return 'crit';
  if (ramPct >= 80 || gpuPct >= 85) return 'warn';
  return 'ok';
}

interface Metrics {
  readonly cpu: Map<string, number>;
  readonly ramTotal: Map<string, number>;
  readonly ramAvailable: Map<string, number>;
  readonly gpuUsed: Map<string, number>;
  readonly gpuTotal: Map<string, number>;
  readonly gpuBusy: Map<string, number>;
  readonly storageTotal: Map<string, number>;
  readonly storageAvailable: Map<string, number>;
  readonly power: Map<string, number>;
  readonly prometheusOk: boolean;
}

async function loadMetrics(): Promise<Metrics> {
  const [cpu, ramTotal, ramAvailable, gpuUsed, gpuTotal, gpuBusy, storageTotal, storageAvailable, power] =
    await Promise.all([
      safeMetric(METRIC_QUERIES.cpu),
      safeMetric(METRIC_QUERIES.ramTotal),
      safeMetric(METRIC_QUERIES.ramAvailable),
      safeMetric(METRIC_QUERIES.gpuUsed),
      safeMetric(METRIC_QUERIES.gpuTotal),
      safeMetric(METRIC_QUERIES.gpuBusy),
      safeMetric(METRIC_QUERIES.storageTotal),
      safeMetric(METRIC_QUERIES.storageAvailable),
      safeMetric(METRIC_QUERIES.power),
    ]);

  return {
    cpu: cpu.map,
    ramTotal: ramTotal.map,
    ramAvailable: ramAvailable.map,
    gpuUsed: gpuUsed.map,
    gpuTotal: gpuTotal.map,
    gpuBusy: gpuBusy.map,
    storageTotal: storageTotal.map,
    storageAvailable: storageAvailable.map,
    power: power.map,
    prometheusOk: [cpu, ramTotal, gpuUsed, storageTotal].some((source) => source.ok),
  };
}

async function buildNode(record: NodeRecord, metrics: Metrics): Promise<FleetNode> {
  const [instancesOutcome] = await Promise.all([listInstances(record.id)]);

  const instances = instancesOutcome.ok ? instancesOutcome.value : [];
  const errors: string[] = [];
  if (!instancesOutcome.ok) errors.push(`lxd ${instancesOutcome.error}`);

  const cpu = metrics.cpu.get(record.id) ?? null;
  const totalBytes = metrics.ramTotal.get(record.id) ?? null;
  const availableBytes = metrics.ramAvailable.get(record.id) ?? null;
  const gpuUsedBytes = metrics.gpuUsed.get(record.id) ?? null;
  const gpuTotalBytes = metrics.gpuTotal.get(record.id) ?? null;
  const gpuBusy = metrics.gpuBusy.get(record.id) ?? null;
  const storageTotalBytes = metrics.storageTotal.get(record.id) ?? null;
  const storageAvailableBytes = metrics.storageAvailable.get(record.id) ?? null;

  const hasMetrics = totalBytes !== null && totalBytes > 0;
  if (!hasMetrics) errors.push('prometheus has no samples for this node');

  const ramPct =
    totalBytes !== null && totalBytes > 0 && availableBytes !== null
      ? ((totalBytes - availableBytes) / totalBytes) * 100
      : 0;

  const gpuPct =
    gpuTotalBytes !== null && gpuTotalBytes > 0 && gpuUsedBytes !== null
      ? (gpuUsedBytes / gpuTotalBytes) * 100
      : (gpuBusy ?? 0);

  const residency = record.residency === 'external' ? 'external' : 'local';

  return {
    id: record.id,
    host: record.host === '' ? record.id : record.host,
    role: record.role === 'control' ? 'control' : 'worker',
    ip: record.ip ?? '',
    cpu_pct: pct(cpu),
    ram_used: gib(totalBytes !== null && availableBytes !== null ? totalBytes - availableBytes : null),
    ram_total: gib(totalBytes),
    gpu_used: gib(gpuUsedBytes),
    gpu_total: gib(gpuTotalBytes),
    power_w: Math.round(metrics.power.get(record.id) ?? 0),
    storage_used: gib(
      storageTotalBytes !== null && storageAvailableBytes !== null
        ? storageTotalBytes - storageAvailableBytes
        : null,
    ),
    storage_total: gib(storageTotalBytes),
    model: deriveModel(record, instances),
    status: classify(instancesOutcome.ok, hasMetrics, ramPct, gpuPct),
    residency,
    instances: instances.map((instance) => ({
      name: instance.name,
      status: instance.status,
      ip: instance.ip,
    })),
    ...(errors.length > 0 ? { error: errors.join('; ') } : {}),
  };
}

/** Collect the whole fleet. `force` bypasses the 5 s cache. */
export async function collectFleet(force = false): Promise<FleetNode[]> {
  if (!force && fleetCache !== null && Date.now() - fleetCache.at < FLEET_CACHE_TTL_MS) {
    return fleetCache.nodes;
  }

  const [{ records, dbError }, metrics] = await Promise.all([loadNodeRecords(), loadMetrics()]);
  const baseRecords = records.length > 0 ? records : configRecords();

  const nodeList = await Promise.all(baseRecords.map((record) => buildNode(record, metrics)));

  const result = nodeList
    .map((node) =>
      dbError !== null
        ? { ...node, error: [`postgres: ${dbError}`, node.error].filter(Boolean).join('; ') }
        : node,
    )
    .sort((a, b) => a.id.localeCompare(b.id));

  fleetCache = { at: Date.now(), nodes: result };
  return result;
}

/** Single node — used by the fleet detail route and deploy preflight. */
export async function collectNode(nodeId: string): Promise<FleetNode> {
  const fleet = await collectFleet();
  const match = fleet.find((node) => node.id === nodeId);
  if (match !== undefined) return match;

  // Not in the cached fleet: still allow configured nodes through.
  if (findNode(nodeId) === undefined) throw ApiError.notFound(`Unknown node "${nodeId}"`);

  const metrics = await loadMetrics();
  const record: NodeRecord = configRecords().find((candidate) => candidate.id === nodeId) ?? {
    id: nodeId,
    host: nodeId,
    role: 'worker',
    ip: '',
    residency: 'local',
    meta: {},
  };
  return buildNode(record, metrics);
}

export default async function fleetRoutes(app: FastifyInstance): Promise<void> {
  app.get('/', { preHandler: requirePermission('fleet:read') }, async (_request, reply) => {
    return reply.send(await collectFleet());
  });

  app.get<{ Params: { node: string } }>(
    '/:node',
    { preHandler: requirePermission('fleet:read') },
    async (request, reply) => {
      return reply.send(await collectNode(request.params.node));
    },
  );

  app.post<{ Params: { node: string } }>(
    '/:node/refresh',
    { preHandler: requirePermission('fleet:refresh') },
    async (request, reply) => {
      const nodeId = request.params.node;
      if (!nodeIds().includes(nodeId) && findNode(nodeId) === undefined) {
        throw ApiError.notFound(`Unknown node "${nodeId}"`);
      }

      const refreshed = await collectNode(nodeId);
      fleetCache = null; // force the next list read to rebuild

      await auditMutation(request, 'fleet.refresh', `node:${nodeId}`, {
        status: refreshed.status,
      });

      return reply.send(refreshed);
    },
  );
}
