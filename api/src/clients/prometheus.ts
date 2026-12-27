/**
 * Prometheus client — instant and range queries, flattened to plain numbers.
 *
 * The API never exposes Prometheus' nested JSON; routes get `Map<label, value>`
 * or arrays of `{t, v}` points and can be written without knowing the wire shape.
 */

import { getConfig } from '../config.js';
import {
  UpstreamError,
  asArray,
  asNumber,
  asRecord,
  asString,
  errorMessage,
  isRecord,
} from '../lib/errors.js';

export interface PromSample {
  readonly metric: Readonly<Record<string, string>>;
  readonly value: number;
  /** Sample timestamp, epoch ms. */
  readonly at: number;
}

export interface PromSeries {
  readonly metric: Readonly<Record<string, string>>;
  readonly points: readonly { readonly t: number; readonly v: number }[];
}

function toLabelMap(metric: unknown): Record<string, string> {
  const record = asRecord(metric);
  const labels: Record<string, string> = {};
  for (const [key, value] of Object.entries(record)) {
    if (typeof value === 'string') labels[key] = value;
  }
  return labels;
}

async function promRequest(path: string, params: Record<string, string>): Promise<unknown> {
  const config = getConfig();
  const url = new URL(`${config.prometheus.url}${path}`);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);

  let response: Response;
  try {
    response = await fetch(url, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(config.prometheus.timeoutMs),
    });
  } catch (err) {
    const name = err instanceof Error ? err.name : '';
    const reason =
      name === 'TimeoutError' || name === 'AbortError'
        ? `no answer within ${config.prometheus.timeoutMs} ms`
        : errorMessage(err);
    throw new UpstreamError('prometheus', `Prometheus unreachable at ${config.prometheus.url}: ${reason}`);
  }

  const text = await response.text();
  if (!response.ok) {
    throw new UpstreamError(
      'prometheus',
      `Prometheus returned HTTP ${response.status} for ${path}`,
      503,
      { upstream_status: response.status },
    );
  }

  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new UpstreamError('prometheus', `Prometheus returned non-JSON for ${path}`, 502);
  }

  const record = asRecord(payload);
  if (asString(record['status']) !== 'success') {
    const error = asString(record['error'], 'unknown error');
    throw new UpstreamError('prometheus', `Prometheus query failed: ${error}`, 503);
  }
  return record['data'];
}

/** `GET /api/v1/query` */
export async function instantQuery(query: string): Promise<PromSample[]> {
  const data = await promRequest('/api/v1/query', { query });
  const result = asArray(asRecord(data)['result']);

  const samples: PromSample[] = [];
  for (const entry of result) {
    const item = asRecord(entry);
    const tuple = asArray(item['value']);
    const value = asNumber(tuple[1]);
    if (!Number.isFinite(value)) continue;
    samples.push({
      metric: toLabelMap(item['metric']),
      value,
      at: asNumber(tuple[0], Date.now() / 1000) * 1000,
    });
  }
  return samples;
}

/** Instant query collapsed to `label -> value` (first sample wins per label). */
export async function instantByLabel(query: string, label: string): Promise<Map<string, number>> {
  const samples = await instantQuery(query);
  const map = new Map<string, number>();
  for (const sample of samples) {
    const key = sample.metric[label];
    if (key !== undefined && !map.has(key)) map.set(key, sample.value);
  }
  return map;
}

/** Instant query for a single scalar; null when the series is absent. */
export async function instantScalar(query: string): Promise<number | null> {
  const samples = await instantQuery(query);
  const first = samples[0];
  return first === undefined ? null : first.value;
}

/** `GET /api/v1/query_range` over epoch-ms bounds. */
export async function rangeQuery(
  query: string,
  startMs: number,
  endMs: number,
  stepSeconds: number,
): Promise<PromSeries[]> {
  const data = await promRequest('/api/v1/query_range', {
    query,
    start: String(Math.floor(startMs / 1000)),
    end: String(Math.floor(endMs / 1000)),
    step: `${Math.max(1, Math.round(stepSeconds))}s`,
  });

  const result = asArray(asRecord(data)['result']);
  const series: PromSeries[] = [];
  for (const entry of result) {
    const item = asRecord(entry);
    const points: { t: number; v: number }[] = [];
    for (const rawPoint of asArray(item['values'])) {
      const tuple = asArray(rawPoint);
      const v = asNumber(tuple[1]);
      if (!Number.isFinite(v)) continue;
      points.push({ t: asNumber(tuple[0]) * 1000, v });
    }
    series.push({ metric: toLabelMap(item['metric']), points });
  }
  return series;
}

/** `GET /-/healthy` — never throws; used by the health route. */
export async function healthy(): Promise<{ ok: boolean; detail: string }> {
  const config = getConfig();
  try {
    const response = await fetch(`${config.prometheus.url}/-/healthy`, {
      signal: AbortSignal.timeout(5_000),
    });
    const text = (await response.text()).trim();
    return { ok: response.ok, detail: text.slice(0, 200) || `HTTP ${response.status}` };
  } catch (err) {
    return { ok: false, detail: errorMessage(err) };
  }
}

/** True when `value` looks like a Prometheus sample record (used in tests/tools). */
export function isSample(value: unknown): value is PromSample {
  return isRecord(value) && typeof value['value'] === 'number';
}
