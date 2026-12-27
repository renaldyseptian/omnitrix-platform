/**
 * Append-only audit log.
 *
 * CONTRACTS.md §D: `audit_events` is INSERT-only from the application. There is
 * deliberately no update/delete helper in this module, and none should be added.
 *
 * Audit writes must never break a request: failures are logged and swallowed so
 * a healthy response is not turned into a 500 by an audit hiccup.
 */

import type { FastifyRequest } from 'fastify';

import { db, auditEvents } from '../db.js';
import { errorMessage } from './errors.js';

export type AuditResult = 'ok' | 'fail';

export interface AuditInput {
  readonly actor: string;
  readonly action: string;
  readonly object: string;
  readonly result: AuditResult;
  readonly ip?: string | null;
  readonly detail?: unknown;
}

/** inet columns reject '' and IPv4-mapped IPv6 prefixes; normalise them away. */
function normaliseIp(ip: string | null | undefined): string | null {
  if (!ip) return null;
  const trimmed = ip.trim();
  if (trimmed === '') return null;
  const unmapped = trimmed.startsWith('::ffff:') ? trimmed.slice(7) : trimmed;
  // Reject anything that is plainly not an address (proxies sometimes add ports).
  if (!/^[0-9a-fA-F:.]{2,45}$/.test(unmapped)) return null;
  return unmapped;
}

/** Strip values that must never land in an audit row. */
function scrubDetail(detail: unknown): unknown {
  if (detail === undefined || detail === null) return null;
  if (typeof detail !== 'object') return detail;
  try {
    const json = JSON.stringify(detail, (key, value: unknown) => {
      const lower = key.toLowerCase();
      if (
        lower.includes('password') ||
        lower.includes('secret') ||
        lower.includes('token') ||
        lower === 'authorization' ||
        lower.includes('api_key') ||
        lower.includes('apikey')
      ) {
        return '[redacted]';
      }
      return value;
    });
    return JSON.parse(json) as unknown;
  } catch {
    return { note: 'detail not serialisable' };
  }
}

export async function writeAudit(input: AuditInput): Promise<void> {
  try {
    await db.insert(auditEvents).values({
      actor: input.actor,
      action: input.action,
      object: input.object,
      result: input.result,
      ip: normaliseIp(input.ip),
      detail: scrubDetail(input.detail) as never,
    });
  } catch (err) {
    // eslint-disable-next-line no-console -- audit failure must be visible but non-fatal
    console.error('[audit] write failed:', errorMessage(err), {
      action: input.action,
      object: input.object,
    });
  }
}

/** Fire-and-forget variant for hot paths (auth guards). */
export function auditAsync(input: AuditInput): void {
  void writeAudit(input);
}

export function requestIp(request: FastifyRequest): string | null {
  return normaliseIp(request.ip);
}

export function actorOf(request: FastifyRequest): string {
  return request.user?.email ?? 'anonymous';
}

/** Convenience wrapper used by every mutating route. */
export async function auditMutation(
  request: FastifyRequest,
  action: string,
  object: string,
  detail?: unknown,
): Promise<void> {
  await writeAudit({
    actor: actorOf(request),
    action,
    object,
    result: 'ok',
    ip: requestIp(request),
    detail,
  });
}

export async function auditFailure(
  request: FastifyRequest,
  action: string,
  object: string,
  detail?: unknown,
): Promise<void> {
  await writeAudit({
    actor: actorOf(request),
    action,
    object,
    result: 'fail',
    ip: requestIp(request),
    detail,
  });
}
