/**
 * Authentication guard + role-based access control.
 *
 * Roles, highest privilege first: admin > operator > developer > viewer.
 *
 *   admin     everything
 *   operator  fleet, deploy, models, keys, monitoring, read users — no user writes
 *   developer read everything, issue/rotate/block keys for their own team
 *   viewer    read-only everywhere
 *
 * Users are re-read from Postgres with a 60 s cache, so deactivating an account
 * or changing a role takes effect within a minute even while a 15 min access
 * token is still valid. If the database is unreachable we serve the last cached
 * copy; with no cache at all the request fails as 503 (upstream), never as 200.
 */

import { eq } from 'drizzle-orm';
import type { FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify';

import { db, users } from '../db.js';
import { auditAsync, requestIp } from '../lib/audit.js';
import { ApiError, UpstreamError, asNullableString, asString, errorMessage } from '../lib/errors.js';
import { verifyAccessToken } from './jwt.js';

export const ROLES = ['admin', 'operator', 'developer', 'viewer'] as const;

export type Role = (typeof ROLES)[number];

/** Higher = more privilege. Useful for "at least developer" style checks. */
export const ROLE_RANK: Readonly<Record<Role, number>> = {
  admin: 40,
  operator: 30,
  developer: 20,
  viewer: 10,
};

export function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}

export interface AuthUser {
  readonly id: string;
  readonly email: string;
  readonly name: string;
  readonly role: Role;
  readonly teamId: string | null;
}

declare module 'fastify' {
  interface FastifyRequest {
    user?: AuthUser;
  }
}

const ALL_ROLES: readonly Role[] = ROLES;

/**
 * The permission matrix. Routes declare *permissions*, never raw role lists, so
 * the effective policy lives in exactly one place (documented in README.md).
 */
export const PERMISSIONS = {
  'fleet:read': ALL_ROLES,
  'fleet:refresh': ['admin', 'operator'],
  'tokens:read': ALL_ROLES,
  'models:read': ALL_ROLES,
  'models:write': ['admin', 'operator'],
  'keys:read': ALL_ROLES,
  'keys:write': ['admin', 'operator', 'developer'],
  'users:read': ALL_ROLES,
  'users:write': ['admin'],
  'teams:read': ALL_ROLES,
  'audit:read': ALL_ROLES,
  'deploy:read': ALL_ROLES,
  'deploy:write': ['admin', 'operator'],
  'sovereign:read': ALL_ROLES,
} as const satisfies Record<string, readonly Role[]>;

export type Permission = keyof typeof PERMISSIONS;

/* ------------------------------------------------------------------ */
/* user lookup (60 s cache)                                            */
/* ------------------------------------------------------------------ */

interface CachedUser {
  readonly user: AuthUser;
  readonly isActive: boolean;
  readonly expiresAt: number;
}

const USER_CACHE_TTL_MS = 60_000;
const userCache = new Map<string, CachedUser>();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function invalidateUserCache(userId?: string): void {
  if (userId === undefined) userCache.clear();
  else userCache.delete(userId);
}

async function loadUser(userId: string): Promise<CachedUser | null> {
  const cached = userCache.get(userId);
  if (cached !== undefined && cached.expiresAt > Date.now()) return cached;

  try {
    const rows = await db
      .select({
        id: users.id,
        email: users.email,
        name: users.name,
        role: users.role,
        teamId: users.teamId,
        isActive: users.isActive,
      })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);

    const row = rows[0];
    if (row === undefined) {
      userCache.delete(userId);
      return null;
    }

    const role = isRole(row.role) ? row.role : 'viewer';
    const entry: CachedUser = {
      user: {
        id: String(row.id),
        email: asString(row.email),
        name: asString(row.name),
        role,
        teamId: asNullableString(row.teamId),
      },
      isActive: row.isActive !== false,
      expiresAt: Date.now() + USER_CACHE_TTL_MS,
    };
    userCache.set(userId, entry);
    return entry;
  } catch (err) {
    // Database down: fall back to the last known good copy rather than locking everyone out.
    if (cached !== undefined) return cached;
    throw new UpstreamError('database', `Identity lookup failed: ${errorMessage(err)}`);
  }
}

/* ------------------------------------------------------------------ */
/* guards                                                              */
/* ------------------------------------------------------------------ */

function bearerToken(request: FastifyRequest): string {
  const header = request.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
    throw ApiError.unauthorized('Missing Authorization: Bearer <token> header');
  }
  const token = header.slice('Bearer '.length).trim();
  if (token === '') throw ApiError.unauthorized('Empty bearer token');
  return token;
}

/** onRequest hook: verifies the JWT and attaches `request.user`. */
export async function authenticate(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
  const claims = await verifyAccessToken(bearerToken(request));

  if (!UUID_RE.test(claims.sub)) throw ApiError.unauthorized('Malformed access token subject');

  const entry = await loadUser(claims.sub);
  if (entry === null) throw ApiError.unauthorized('Account no longer exists');
  if (!entry.isActive) throw ApiError.unauthorized('Account is deactivated');

  request.user = entry.user;
}

/** Throws 401 when a handler is reached without authentication. */
export function currentUser(request: FastifyRequest): AuthUser {
  const user = request.user;
  if (user === undefined) throw ApiError.unauthorized();
  return user;
}

/**
 * preHandler factory. `admin` always passes (it holds every permission);
 * otherwise the caller's role must be in the list.
 */
export function requireRole(...roles: Role[]): preHandlerHookHandler {
  const allowed = new Set<Role>(roles);
  return async function roleGuard(request: FastifyRequest): Promise<void> {
    const user = request.user;
    if (user === undefined) throw ApiError.unauthorized();

    if (user.role === 'admin' || allowed.has(user.role)) return;

    auditAsync({
      actor: user.email,
      action: 'rbac.denied',
      object: `${request.method} ${request.url}`,
      result: 'fail',
      ip: requestIp(request),
      detail: { role: user.role, required: roles },
    });

    throw ApiError.forbidden(
      `Role "${user.role}" cannot perform this action (requires: ${roles.join(' or ')})`,
    );
  };
}

/** preHandler factory driven by the matrix above. */
export function requirePermission(permission: Permission): preHandlerHookHandler {
  return requireRole(...PERMISSIONS[permission]);
}

/**
 * Key ownership rule for `keys:write`: admins and operators manage every key,
 * a developer only the keys belonging to their own team.
 */
export function canManageKey(user: AuthUser, keyTeamId: string | null): boolean {
  if (user.role === 'admin' || user.role === 'operator') return true;
  if (user.role !== 'developer') return false;
  if (user.teamId === null) return false;
  return keyTeamId === user.teamId;
}
