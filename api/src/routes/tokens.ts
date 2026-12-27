/**
 * /api/tokens — spend and traffic analytics.
 *
 * There is no enterprise spend-report endpoint on this LiteLLM build, so every
 * number here is aggregated in-process from GET /spend/logs rows. Results are
 * memoised for 30 s; the raw log page is cached separately (also 30 s) so the
 * five widgets on the dashboard cost one upstream call, not five.
 */

import type { FastifyInstance } from 'fastify';

import { requirePermission } from '../auth/rbac.js';
import { listKeys, spendLogs, type SpendLogRow } from '../clients/litellm.js';
import { getConfig } from '../config.js';

const CACHE_TTL_MS = 30_000;

const RANGE_MS = {
  '1h': 3_600_000,
  '24h': 86_400_000,
  '7d': 604_800_000,
} as const;

type RangeKey = keyof typeof RANGE_MS;

const RANGE_VALUES = ['1h', '24h', '7d'] as const;
const BUCKET_VALUES = ['5m', '1h'] as const;

type Bucket = (typeof BUCKET_VALUES)[number];

interface CacheEntry {
  readonly expiresAt: number;
  readonly value: Promise<unknown>;
}

const cache = new Map<string, CacheEntry>();

async function cached<T>(key: string, loader: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit !== undefined && hit.expiresAt > Date.now()) return hit.value as Promise<T>;

  const value = loader();
  cache.set(key, { expiresAt: Date.now() + CACHE_TTL_MS, value });
  try {
    return await value;
  } catch (err) {
    cache.delete(key);
    throw err;
  }
}

function round(value: number, decimals = 6): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function percentile(sortedAsc: readonly number[], p: number): number {
  if (sortedAsc.length === 0) return 0;
  const index = Math.min(
    sortedAsc.length - 1,
    Math.max(0, Math.ceil(p * sortedAsc.length) - 1),
  );
  return sortedAsc[index] ?? 0;
}

/* ------------------------------------------------------------------ */
/* alias resolution                                                    */
/* ------------------------------------------------------------------ */

const keyAliases = new Map<string, string>();
let keyAliasesAt = 0;

async function aliasLookup(): Promise<Map<string, string>> {
  if (keyAliases.size > 0 && Date.now() - keyAliasesAt < 60_000) return keyAliases;

  try {
    const keys = await listKeys();
    keyAliases.clear();
    for (const key of keys) keyAliases.set(key.id, key.alias);
    keyAliasesAt = Date.now();
  } catch {
    // Spend is still useful without pretty aliases; fall back to suffixes.
  }
  return keyAliases;
}

const MASTER_KEY_MARKERS = new Set([
  'litellm_proxy_master_key',
  'litellm_proxy_admin',
  'master_key',
  '',
]);

function resolveAlias(row: SpendLogRow, lookup: Map<string, string>): string {
  if (row.key_alias !== null && row.key_alias !== '') return row.key_alias;
  if (MASTER_KEY_MARKERS.has(row.api_key)) return 'master';
  return lookup.get(row.api_key) ?? `key-${row.api_key.slice(-6)}`;
}

/* ------------------------------------------------------------------ */
/* aggregation                                                         */
/* ------------------------------------------------------------------ */

interface LoadedRows {
  readonly rows: SpendLogRow[];
  readonly cutoff: number;
}

async function loadRows(range: RangeKey): Promise<LoadedRows> {
  const { spendLogLimit } = getConfig().litellm;
  const cutoff = Date.now() - RANGE_MS[range];

  const all = await cached(`spend:${spendLogLimit}`, () => spendLogs(spendLogLimit));
  return { rows: all.filter((row) => row.start_ms >= cutoff), cutoff };
}

function summarise(rows: readonly SpendLogRow[]): {
  requests: number;
  tokens_in: number;
  tokens_out: number;
  spend: number;
  latency_p50: number;
  latency_p95: number;
} {
  let tokensIn = 0;
  let tokensOut = 0;
  let spend = 0;
  const latencies: number[] = [];

  for (const row of rows) {
    tokensIn += row.prompt_tokens;
    tokensOut += row.completion_tokens;
    spend += row.spend;
    if (row.duration_ms > 0) latencies.push(row.duration_ms);
  }
  latencies.sort((a, b) => a - b);

  return {
    requests: rows.length,
    tokens_in: tokensIn,
    tokens_out: tokensOut,
    spend: round(spend),
    latency_p50: Math.round(percentile(latencies, 0.5)),
    latency_p95: Math.round(percentile(latencies, 0.95)),
  };
}

interface ModelBucket {
  requests: number;
  tokens: number;
  spend: number;
}

function byModel(rows: readonly SpendLogRow[]): { model: string; requests: number; tokens: number; spend: number }[] {
  const buckets = new Map<string, ModelBucket>();
  for (const row of rows) {
    const current = buckets.get(row.model) ?? { requests: 0, tokens: 0, spend: 0 };
    current.requests += 1;
    current.tokens += row.total_tokens;
    current.spend += row.spend;
    buckets.set(row.model, current);
  }
  return [...buckets.entries()]
    .map(([model, bucket]) => ({
      model,
      requests: bucket.requests,
      tokens: bucket.tokens,
      spend: round(bucket.spend),
    }))
    .sort((a, b) => b.spend - a.spend);
}

interface KeyBucket {
  alias: string;
  requests: number;
  tokens: number;
  spend: number;
}

function byKey(rows: readonly SpendLogRow[], lookup: Map<string, string>): KeyBucket[] {
  const buckets = new Map<string, KeyBucket>();
  for (const row of rows) {
    const alias = resolveAlias(row, lookup);
    const current = buckets.get(alias) ?? { alias, requests: 0, tokens: 0, spend: 0 };
    current.requests += 1;
    current.tokens += row.total_tokens;
    current.spend += row.spend;
    buckets.set(alias, current);
  }
  return [...buckets.values()]
    .map((bucket) => ({ ...bucket, spend: round(bucket.spend) }))
    .sort((a, b) => b.spend - a.spend);
}

interface TimeseriesPoint {
  t: string;
  model: string;
  tokens_in: number;
  tokens_out: number;
}

function timeseries(rows: readonly SpendLogRow[], bucket: Bucket): TimeseriesPoint[] {
  const bucketMs = bucket === '5m' ? 300_000 : 3_600_000;
  const buckets = new Map<string, TimeseriesPoint>();

  for (const row of rows) {
    const start = Math.floor(row.start_ms / bucketMs) * bucketMs;
    const key = `${start}|${row.model}`;
    const point = buckets.get(key) ?? {
      t: new Date(start).toISOString(),
      model: row.model,
      tokens_in: 0,
      tokens_out: 0,
    };
    point.tokens_in += row.prompt_tokens;
    point.tokens_out += row.completion_tokens;
    buckets.set(key, point);
  }

  return [...buckets.values()].sort((a, b) => {
    if (a.t === b.t) return a.model.localeCompare(b.model);
    return a.t.localeCompare(b.t);
  });
}

function spendRows(rows: readonly SpendLogRow[], limit: number, lookup: Map<string, string>) {
  return rows.slice(0, limit).map((row) => ({
    request_id: row.request_id,
    model: row.model,
    key_alias: resolveAlias(row, lookup),
    prompt_tokens: row.prompt_tokens,
    completion_tokens: row.completion_tokens,
    latency_ms: Math.round(row.duration_ms),
    spend: round(row.spend),
    at: new Date(row.start_ms).toISOString(),
  }));
}

/* ------------------------------------------------------------------ */
/* schemas                                                             */
/* ------------------------------------------------------------------ */

const rangeOnlySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    range: { type: 'string', enum: RANGE_VALUES, default: '24h' },
  },
} as const;

const rangeBucketSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    range: { type: 'string', enum: RANGE_VALUES, default: '24h' },
    bucket: { type: 'string', enum: BUCKET_VALUES },
  },
} as const;

const requestsSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    limit: { type: 'integer', minimum: 1, maximum: 200, default: 20 },
  },
} as const;

interface RangeQuery {
  range: RangeKey;
}

interface RangeBucketQuery extends RangeQuery {
  bucket?: Bucket;
}

interface RequestsQuery {
  limit: number;
}

function defaultBucket(range: RangeKey): Bucket {
  return range === '7d' ? '1h' : '5m';
}

export default async function tokenRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Querystring: RangeQuery }>(
    '/summary',
    { schema: { querystring: rangeOnlySchema }, preHandler: requirePermission('tokens:read') },
    async (request, reply) => {
      const { range } = request.query;
      const payload = await cached(`summary:${range}`, async () => {
        const { rows } = await loadRows(range);
        return summarise(rows);
      });
      return reply.send(payload);
    },
  );

  app.get<{ Querystring: RangeBucketQuery }>(
    '/timeseries',
    { schema: { querystring: rangeBucketSchema }, preHandler: requirePermission('tokens:read') },
    async (request, reply) => {
      const range = request.query.range;
      const bucket = request.query.bucket ?? defaultBucket(range);

      const payload = await cached(`timeseries:${range}:${bucket}`, async () => {
        const { rows } = await loadRows(range);
        return { bucket, range, points: timeseries(rows, bucket) };
      });
      return reply.send(payload);
    },
  );

  app.get<{ Querystring: RangeQuery }>(
    '/by-model',
    { schema: { querystring: rangeOnlySchema }, preHandler: requirePermission('tokens:read') },
    async (request, reply) => {
      const { range } = request.query;
      const payload = await cached(`by-model:${range}`, async () => {
        const { rows } = await loadRows(range);
        return byModel(rows);
      });
      return reply.send(payload);
    },
  );

  app.get<{ Querystring: RangeQuery }>(
    '/by-key',
    { schema: { querystring: rangeOnlySchema }, preHandler: requirePermission('tokens:read') },
    async (request, reply) => {
      const { range } = request.query;
      const payload = await cached(`by-key:${range}`, async () => {
        const [{ rows }, lookup] = await Promise.all([loadRows(range), aliasLookup()]);
        return byKey(rows, lookup);
      });
      return reply.send(payload);
    },
  );

  app.get<{ Querystring: RequestsQuery }>(
    '/requests',
    { schema: { querystring: requestsSchema }, preHandler: requirePermission('tokens:read') },
    async (request, reply) => {
      const { limit } = request.query;
      const payload = await cached(`requests:${limit}`, async () => {
        const [{ rows }, lookup] = await Promise.all([loadRows('7d'), aliasLookup()]);
        return spendRows(rows, limit, lookup);
      });
      return reply.send(payload);
    },
  );

  // Diagnostics for the dashboard footer: how much of the log window we hold.
  app.get(
    '/window',
    { preHandler: requirePermission('tokens:read') },
    async (_request, reply) => {
      const { spendLogLimit } = getConfig().litellm;
      const { rows, cutoff } = await loadRows('7d');
      return reply.send({
        limit: spendLogLimit,
        rows: rows.length,
        oldest: rows.length > 0 ? new Date(rows[rows.length - 1]?.start_ms ?? cutoff).toISOString() : null,
        cutoff: new Date(cutoff).toISOString(),
        note:
          rows.length >= spendLogLimit
            ? 'log window saturated: raise SPEND_LOG_LIMIT or roll up into spend_rollup for exact 7d totals'
            : 'all rows in range are included',
      });
    },
  );
}

/** Exposed for tests/diagnostics — pure functions over spend rows. */
export { summarise as summariseSpend, byModel as aggregateByModel, byKey as aggregateByKey, timeseries as aggregateTimeseries };
