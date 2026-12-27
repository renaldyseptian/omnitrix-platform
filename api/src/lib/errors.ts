/**
 * API error taxonomy + safe coercion helpers for untrusted upstream JSON.
 *
 * Routes throw ApiError; the global error handler in server.ts renders
 * `{ error: { code, message, detail? } }` with the right status. Upstreams
 * (LiteLLM, Prometheus, LXD) throw UpstreamError so a dead backend always
 * surfaces as 503 with a JSON body — never an unhandled rejection.
 */

export type ApiErrorCode =
  | 'bad_request'
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'unprocessable'
  | 'upstream_unavailable'
  | 'upstream_error'
  | 'not_implemented'
  | 'internal';

export type UpstreamName = 'litellm' | 'prometheus' | 'lxd' | 'ssh' | 'database';

export interface ErrorBody {
  error: {
    code: ApiErrorCode;
    message: string;
    detail?: unknown;
  };
}

export class ApiError extends Error {
  readonly statusCode: number;
  readonly code: ApiErrorCode;
  readonly detail: unknown;

  constructor(statusCode: number, code: ApiErrorCode, message: string, detail?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.statusCode = statusCode;
    this.code = code;
    this.detail = detail;
  }

  toBody(): ErrorBody {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.detail === undefined ? {} : { detail: this.detail }),
      },
    };
  }

  static badRequest(message: string, detail?: unknown): ApiError {
    return new ApiError(400, 'bad_request', message, detail);
  }

  static unauthorized(message = 'Authentication required'): ApiError {
    return new ApiError(401, 'unauthorized', message);
  }

  static forbidden(message = 'Insufficient role for this action'): ApiError {
    return new ApiError(403, 'forbidden', message);
  }

  static notFound(message: string): ApiError {
    return new ApiError(404, 'not_found', message);
  }

  static conflict(message: string): ApiError {
    return new ApiError(409, 'conflict', message);
  }

  static notImplemented(message: string): ApiError {
    return new ApiError(501, 'not_implemented', message);
  }
}

/** A backend we depend on failed. Always renders as 503. */
export class UpstreamError extends ApiError {
  readonly upstream: UpstreamName;

  constructor(upstream: UpstreamName, message: string, statusCode = 503, detail?: unknown) {
    super(statusCode, statusCode === 501 ? 'not_implemented' : 'upstream_unavailable', message, detail);
    this.name = 'UpstreamError';
    this.upstream = upstream;
  }
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  try {
    return JSON.stringify(err);
  } catch {
    return 'unknown error';
  }
}

/* ------------------------------------------------------------------ */
/* safe coercion — upstream payloads are `unknown` by contract         */
/* ------------------------------------------------------------------ */

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function asString(value: unknown, fallback = ''): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return fallback;
}

export function asNullableString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const str = asString(value, '');
  return str === '' ? null : str;
}

export function asNumber(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

export function asNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === 'string');
}

/** Strip any secret material from a string that may be echoed back to a client. */
export function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length >= 8) out = out.split(secret).join('[redacted]');
  }
  return out;
}
