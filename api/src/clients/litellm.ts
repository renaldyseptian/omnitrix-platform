/**
 * LiteLLM proxy client.
 *
 * Hard rules baked in here:
 *  - the master key never leaves this module (it is used for the Authorization
 *    header and scrubbed from every message we surface);
 *  - every call has a hard timeout, so a hung proxy becomes a 503, not a stalled
 *    request;
 *  - enterprise-only endpoints (/organization/*, /global/spend/report,
 *    /spend/report) are refused here with 501 — this deployment is OSS LiteLLM,
 *    so callers must aggregate /spend/logs in code instead.
 */

import { createHash } from 'node:crypto';

import { getConfig } from '../config.js';
import {
  ApiError,
  UpstreamError,
  asArray,
  asNullableNumber,
  asNullableString,
  asNumber,
  asRecord,
  asString,
  asStringArray,
  errorMessage,
  isRecord,
  redact,
} from '../lib/errors.js';

/* ------------------------------------------------------------------ */
/* public types                                                        */
/* ------------------------------------------------------------------ */

/** Row from GET /spend/logs (verified shape). */
export interface SpendLogRow {
  readonly request_id: string;
  readonly call_type: string;
  readonly api_key: string;
  readonly spend: number;
  readonly total_tokens: number;
  readonly prompt_tokens: number;
  readonly completion_tokens: number;
  readonly start_ms: number;
  readonly end_ms: number | null;
  readonly duration_ms: number;
  readonly model: string;
  readonly key_alias: string | null;
}

export interface LiteLlmModel {
  readonly id: string;
  readonly owned_by: string;
}

export interface LiteLlmModelInfo {
  readonly litellm_id: string | null;
  readonly model_name: string;
  readonly provider: string | null;
  readonly api_base: string | null;
}

export interface LiteLlmKey {
  /** LiteLLM token id (safe to expose — it is a hash, not the secret). */
  readonly id: string;
  readonly alias: string;
  /** Last 4 chars of the secret key, e.g. `…a1b2`. */
  readonly key_suffix: string;
  readonly models: string[];
  readonly budget: number | null;
  readonly spend: number;
  readonly rpm: number | null;
  readonly expires_at: string | null;
  readonly blocked: boolean;
}

export interface GenerateKeyInput {
  readonly alias: string;
  readonly models: string[];
  readonly teamId?: string | null;
  readonly budget?: number | null;
  readonly budgetDuration?: string | null;
  readonly rpm?: number | null;
  readonly duration?: string | null;
}

export interface GeneratedKey {
  /** The secret. Returned to the caller exactly once — never persisted. */
  readonly key: string;
  readonly id: string;
  readonly key_suffix: string;
  readonly alias: string;
}

export interface LiteLlmUser {
  readonly user_id: string;
  readonly user_email: string | null;
  readonly user_alias: string | null;
  readonly role: string | null;
}

export interface LiteLlmTeam {
  readonly team_id: string;
  readonly team_alias: string | null;
  readonly max_budget: number | null;
  readonly spend: number;
}

/* ------------------------------------------------------------------ */
/* transport                                                           */
/* ------------------------------------------------------------------ */

const ENTERPRISE_PREFIXES = ['/organization', '/global/spend', '/spend/report', '/spend/calculate'];

function assertSupported(path: string): void {
  for (const prefix of ENTERPRISE_PREFIXES) {
    if (path.startsWith(prefix)) {
      throw ApiError.notImplemented(
        `${path} is LiteLLM-enterprise only and is not available on this deployment. ` +
          'Token spend is aggregated from /spend/logs inside the control API instead.',
      );
    }
  }
}

function scrub(text: string): string {
  const { masterKey } = getConfig().litellm;
  const redacted = redact(text, [masterKey]);
  // Belt and braces: never echo anything that looks like a LiteLLM secret.
  return redacted.replace(/sk-[A-Za-z0-9_-]{8,}/g, 'sk-[redacted]');
}

function upstreamMessage(payload: string): string {
  try {
    const parsed: unknown = JSON.parse(payload);
    if (isRecord(parsed)) {
      const err = parsed['error'];
      if (typeof err === 'string') return err;
      if (isRecord(err)) {
        const message = err['message'];
        if (typeof message === 'string') return message;
      }
      const detail = parsed['detail'];
      if (typeof detail === 'string') return detail;
      const message = parsed['message'];
      if (typeof message === 'string') return message;
    }
  } catch {
    /* not JSON — fall through */
  }
  return payload.slice(0, 400);
}

function mapHttpError(status: number, payload: string): never {
  const detail = scrub(upstreamMessage(payload));

  if (status === 401 || status === 403) {
    throw new UpstreamError(
      'litellm',
      `LiteLLM rejected the control API credentials (HTTP ${status}). Check LITELLM_MASTER_KEY.`,
      502,
      { upstream_status: status },
    );
  }
  if (status === 501) {
    throw ApiError.notImplemented(`LiteLLM does not support this endpoint: ${detail}`);
  }
  if (status >= 500) {
    throw new UpstreamError('litellm', `LiteLLM error (HTTP ${status}): ${detail}`, 503, {
      upstream_status: status,
    });
  }
  throw new ApiError(400, 'bad_request', `LiteLLM rejected the request: ${detail}`, {
    upstream_status: status,
  });
}

interface RequestOptions {
  readonly method?: 'GET' | 'POST' | 'DELETE' | 'PUT';
  readonly path: string;
  readonly query?: Record<string, string | number | boolean | undefined>;
  readonly body?: unknown;
  readonly timeoutMs?: number;
}

async function request(opts: RequestOptions): Promise<unknown> {
  assertSupported(opts.path);

  const config = getConfig();
  const base = `${config.litellm.url}${opts.path}`;
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    throw new UpstreamError('litellm', `LITELLM_URL is not a valid URL: ${config.litellm.url}`, 503);
  }
  for (const [key, value] of Object.entries(opts.query ?? {})) {
    if (value !== undefined) url.searchParams.set(key, String(value));
  }

  const timeoutMs = opts.timeoutMs ?? config.litellm.timeoutMs;

  let response: Response;
  try {
    response = await fetch(url, {
      method: opts.method ?? 'GET',
      headers: {
        authorization: `Bearer ${config.litellm.masterKey}`,
        accept: 'application/json',
        ...(opts.body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const name = err instanceof Error ? err.name : '';
    if (name === 'TimeoutError' || name === 'AbortError') {
      throw new UpstreamError(
        'litellm',
        `LiteLLM did not answer within ${timeoutMs} ms (${config.litellm.url})`,
      );
    }
    throw new UpstreamError(
      'litellm',
      `LiteLLM is unreachable at ${config.litellm.url}: ${scrub(errorMessage(err))}`,
    );
  }

  const text = await response.text();
  if (!response.ok) mapHttpError(response.status, text);
  if (text.trim() === '') return null;

  try {
    return JSON.parse(text) as unknown;
  } catch {
    // Health endpoints legitimately return plain text.
    return text;
  }
}

/* ------------------------------------------------------------------ */
/* parsers                                                             */
/* ------------------------------------------------------------------ */

function toEpochMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    // LiteLLM emits ISO strings, but be forgiving: <1e11 is seconds, else ms.
    return value < 1e11 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const numeric = Number(value);
    if (Number.isFinite(numeric) && /^\d+(\.\d+)?$/.test(value.trim())) return toEpochMs(numeric);
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

function parseSpendRow(raw: unknown): SpendLogRow | null {
  const row = asRecord(raw);
  const start = toEpochMs(row['startTime']);
  if (start === null) return null;

  const end = toEpochMs(row['endTime']);
  const explicitDuration = asNullableNumber(row['request_duration_ms']);
  const metadata = asRecord(row['metadata']);

  return {
    request_id: asString(row['request_id'], asString(row['litellm_call_id'], 'unknown')),
    call_type: asString(row['call_type'], 'completion'),
    api_key: asString(row['api_key']),
    spend: asNumber(row['spend']),
    total_tokens: asNumber(row['total_tokens']),
    prompt_tokens: asNumber(row['prompt_tokens']),
    completion_tokens: asNumber(row['completion_tokens']),
    start_ms: start,
    end_ms: end,
    duration_ms: explicitDuration ?? (end !== null ? Math.max(0, end - start) : 0),
    model: asString(row['model'], 'unknown'),
    key_alias: asNullableString(row['key_alias'] ?? metadata['key_alias']),
  };
}

function parseKey(raw: unknown): LiteLlmKey | null {
  if (typeof raw === 'string') {
    // /key/list without return_full_object=true yields bare hashes.
    return {
      id: raw,
      alias: `key-${raw.slice(-6)}`,
      key_suffix: raw.slice(-4),
      models: [],
      budget: null,
      spend: 0,
      rpm: null,
      expires_at: null,
      blocked: false,
    };
  }

  const record = asRecord(raw);
  if (Object.keys(record).length === 0) return null;

  const token = asNullableString(record['token'] ?? record['key_id'] ?? record['key_name']);
  const secret = asNullableString(record['key']);
  const id =
    token ?? (secret !== null ? createHash('sha256').update(secret).digest('hex').slice(0, 32) : null);
  if (id === null) return null;

  const suffix = (() => {
    if (secret !== null && secret.length >= 4) return secret.slice(-4);
    const displayName = asNullableString(record['key_name']);
    if (displayName !== null && /^sk-\.\.\..{2,}$/.test(displayName)) return displayName.slice(-4);
    return id.slice(-4);
  })();
  const expires = toEpochMs(record['expires']);

  return {
    id,
    alias: asString(record['key_alias'] ?? record['key_name'], `key-${suffix}`),
    key_suffix: suffix,
    models: asStringArray(record['models']),
    budget: asNullableNumber(record['max_budget'] ?? record['budget']),
    spend: asNumber(record['spend']),
    rpm: asNullableNumber(record['rpm_limit']),
    expires_at: expires === null ? null : new Date(expires).toISOString(),
    blocked: record['blocked'] === true,
  };
}

/* ------------------------------------------------------------------ */
/* endpoints                                                           */
/* ------------------------------------------------------------------ */

/** GET /health/readiness — never throws; health aggregation must not fail here. */
export async function readiness(): Promise<{ ok: boolean; detail: string }> {
  try {
    const payload = await request({ path: '/health/readiness', timeoutMs: 5_000 });
    const record = asRecord(payload);
    const status = asString(record['status'], typeof payload === 'string' ? payload : 'unknown');
    const healthy = status.toLowerCase().includes('healthy') || status.toLowerCase() === 'ok';
    return { ok: healthy, detail: status.slice(0, 200) };
  } catch (err) {
    return { ok: false, detail: scrub(errorMessage(err)) };
  }
}

/** GET /v1/models */
export async function listModels(): Promise<LiteLlmModel[]> {
  const payload = await request({ path: '/v1/models' });
  const data = asArray(asRecord(payload)['data']);
  return data
    .map((entry) => {
      const record = asRecord(entry);
      const id = asString(record['id']);
      return id === '' ? null : { id, owned_by: asString(record['owned_by'], 'litellm') };
    })
    .filter((entry): entry is LiteLlmModel => entry !== null);
}

/** GET /model/info — includes the LiteLLM-internal id needed by /model/delete. */
export async function modelInfo(): Promise<LiteLlmModelInfo[]> {
  const payload = await request({ path: '/model/info' });
  const record = asRecord(payload);
  const data = asArray(record['data'] ?? payload);

  return data
    .map((entry) => {
      const item = asRecord(entry);
      const info = asRecord(item['model_info']);
      const params = asRecord(item['litellm_params']);
      const name = asString(info['key'] ?? item['model_name']);
      if (name === '') return null;
      return {
        litellm_id: asNullableString(info['id']),
        model_name: name,
        provider: asNullableString(params['custom_llm_provider']),
        api_base: asNullableString(params['api_base']),
      };
    })
    .filter((entry): entry is LiteLlmModelInfo => entry !== null);
}

/** GET /spend/logs?limit= — newest first. */
export async function spendLogs(limit?: number): Promise<SpendLogRow[]> {
  const { spendLogLimit } = getConfig().litellm;
  const payload = await request({ path: '/spend/logs', query: { limit: limit ?? spendLogLimit } });
  const rows = Array.isArray(payload) ? payload : asArray(asRecord(payload)['data']);
  return rows
    .map(parseSpendRow)
    .filter((row): row is SpendLogRow => row !== null)
    .sort((a, b) => b.start_ms - a.start_ms);
}

/** GET /key/list?return_full_object=true — LiteLLM rejects size > 100. */
export async function listKeys(): Promise<LiteLlmKey[]> {
  const payload = await request({
    path: '/key/list',
    query: { return_full_object: 'true', size: 100 },
  });
  const record = asRecord(payload);
  const raw = Array.isArray(payload) ? payload : asArray(record['keys'] ?? record['data']);
  return raw.map(parseKey).filter((key): key is LiteLlmKey => key !== null);
}

/** GET /key/info?key= */
export async function keyInfo(key: string): Promise<LiteLlmKey | null> {
  const payload = await request({ path: '/key/info', query: { key } });
  const record = asRecord(payload);
  return parseKey(record['info'] ?? payload);
}

/** POST /key/generate — the only place a plaintext key exists. */
export async function generateKey(input: GenerateKeyInput): Promise<GeneratedKey> {
  const payload = await request({
    method: 'POST',
    path: '/key/generate',
    body: {
      key_alias: input.alias,
      models: input.models,
      ...(input.teamId ? { team_id: input.teamId } : {}),
      ...(input.budget === null || input.budget === undefined ? {} : { max_budget: input.budget }),
      ...(input.budgetDuration ? { budget_duration: input.budgetDuration } : {}),
      ...(input.rpm === null || input.rpm === undefined ? {} : { rpm_limit: input.rpm }),
      ...(input.duration ? { duration: input.duration } : {}),
      ...(input.models.includes('*') ? { key_type: 'management' } : {}),
    },
  });

  const record = asRecord(payload);
  const secret = asString(record['key'] ?? record['token'], '');
  if (secret === '') {
    throw new UpstreamError('litellm', 'LiteLLM returned no key material for /key/generate', 502);
  }

  const id = asNullableString(record['token'] ?? record['key_id']) ?? asString(record['key_name'], '');
  return {
    key: secret,
    id: id !== '' ? id : `key-${secret.slice(-4)}`,
    key_suffix: secret.slice(-4),
    alias: asString(record['key_alias'] ?? record['key_name'], input.alias),
  };
}

/** POST /key/update — used for blocking. */
export async function updateKey(body: Record<string, unknown>): Promise<void> {
  await request({ method: 'POST', path: '/key/update', body });
}

/** POST /key/delete */
export async function deleteKey(key: string): Promise<void> {
  await request({ method: 'POST', path: '/key/delete', body: { keys: [key] } });
}

/** POST /model/new */
export async function newModel(body: Record<string, unknown>): Promise<{ litellm_id: string | null }> {
  const payload = await request({ method: 'POST', path: '/model/new', body });
  const record = asRecord(payload);
  const info = asRecord(record['model_info']);
  return { litellm_id: asNullableString(info['id'] ?? record['model_id']) };
}

/** POST /model/delete */
export async function deleteModel(id: string): Promise<void> {
  await request({ method: 'POST', path: '/model/delete', body: { id } });
}

/** GET /user/list */
export async function listUsers(): Promise<LiteLlmUser[]> {
  const payload = await request({ path: '/user/list' });
  const record = asRecord(payload);
  const rows = Array.isArray(payload) ? payload : asArray(record['users'] ?? record['data']);
  return rows.map((entry) => {
    const item = asRecord(entry);
    return {
      user_id: asString(item['user_id']),
      user_email: asNullableString(item['user_email']),
      user_alias: asNullableString(item['user_alias']),
      role: asNullableString(item['user_role'] ?? item['role']),
    };
  });
}

/** POST /user/new */
export async function newUser(body: Record<string, unknown>): Promise<void> {
  await request({ method: 'POST', path: '/user/new', body });
}

/** GET /team/list */
export async function listTeams(): Promise<LiteLlmTeam[]> {
  const payload = await request({ path: '/team/list' });
  const record = asRecord(payload);
  const rows = Array.isArray(payload) ? payload : asArray(record['teams'] ?? record['data']);
  return rows.map((entry) => {
    const item = asRecord(entry);
    return {
      team_id: asString(item['team_id']),
      team_alias: asNullableString(item['team_alias']),
      max_budget: asNullableNumber(item['max_budget']),
      spend: asNumber(item['spend']),
    };
  });
}

/** POST /team/new */
export async function newTeam(body: Record<string, unknown>): Promise<void> {
  await request({ method: 'POST', path: '/team/new', body });
}

/** GET /audit — LiteLLM's own audit trail (read-only, best effort). */
export async function auditTrail(limit = 100): Promise<unknown[]> {
  const payload = await request({ path: '/audit', query: { limit } });
  const record = asRecord(payload);
  return Array.isArray(payload) ? payload : asArray(record['data'] ?? record['audit_logs']);
}
