/**
 * /api/auth — login, refresh, logout, me.
 *
 * Access token: JWT HS256, 15 min (JWT_TTL).
 * Refresh token: 32 random bytes, 7 days (REFRESH_TTL), stored only as a SHA-256
 * hash, rotated on every use, revoked on logout.
 */

import { eq } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply } from 'fastify';

import { getConfig } from '../config.js';
import { db, teams, users } from '../db.js';
import {
  issueRefreshToken,
  revokeRefreshToken,
  rotateRefreshToken,
  signAccessToken,
  verifyAccessToken,
} from '../auth/jwt.js';
import { hashPassword, verifyPassword } from '../auth/password.js';
import { authenticate, currentUser } from '../auth/rbac.js';
import { auditAsync, requestIp, writeAudit } from '../lib/audit.js';
import { ApiError, UpstreamError, asNullableString, asRecord, asString, errorMessage } from '../lib/errors.js';

const EMAIL_PATTERN = '^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$';

const loginSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['email', 'password'],
  properties: {
    email: { type: 'string', minLength: 3, maxLength: 254, pattern: EMAIL_PATTERN },
    password: { type: 'string', minLength: 1, maxLength: 256 },
  },
} as const;

const refreshSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    refresh: { type: 'string', minLength: 16, maxLength: 512 },
  },
} as const;

interface LoginBody {
  email: string;
  password: string;
}

interface RefreshBody {
  refresh?: string;
}

interface UserRowShape {
  readonly id: unknown;
  readonly email: unknown;
  readonly name: unknown;
  readonly role: unknown;
  readonly teamId: unknown;
  readonly isActive: unknown;
  readonly passwordHash: unknown;
}

function publicUser(row: UserRowShape): { id: string; email: string; name: string; role: string } {
  return {
    id: String(row.id),
    email: asString(row.email),
    name: asString(row.name),
    role: asString(row.role, 'viewer'),
  };
}

/**
 * A fixed argon2 hash used to burn the same CPU time when the email does not
 * exist, so login timing cannot be used to enumerate accounts.
 */
let decoyHash: Promise<string> | null = null;
function getDecoyHash(): Promise<string> {
  decoyHash ??= hashPassword('omnitrix-decoy-password-value');
  return decoyHash;
}

async function loadUserByEmail(email: string): Promise<UserRowShape | null> {
  try {
    const rows = await db
      .select({
        id: users.id,
        email: users.email,
        name: users.name,
        role: users.role,
        teamId: users.teamId,
        isActive: users.isActive,
        passwordHash: users.passwordHash,
      })
      .from(users)
      .where(eq(users.email, email))
      .limit(1);
    return rows[0] ?? null;
  } catch (err) {
    throw new UpstreamError('database', `Login lookup failed: ${errorMessage(err)}`);
  }
}

async function loadUserById(id: string): Promise<UserRowShape | null> {
  try {
    const rows = await db
      .select({
        id: users.id,
        email: users.email,
        name: users.name,
        role: users.role,
        teamId: users.teamId,
        isActive: users.isActive,
        passwordHash: users.passwordHash,
      })
      .from(users)
      .where(eq(users.id, id))
      .limit(1);
    return rows[0] ?? null;
  } catch (err) {
    throw new UpstreamError('database', `User lookup failed: ${errorMessage(err)}`);
  }
}

function setRefreshCookie(reply: FastifyReply, token: string): void {
  const config = getConfig();
  reply.setCookie(config.cookieName, token, {
    httpOnly: true,
    sameSite: 'lax',
    path: '/api/auth',
    secure: config.cookieSecure,
    maxAge: config.refreshTtlSec,
  });
}

function clearRefreshCookie(reply: Parameters<typeof authenticate>[1]): void {
  const config = getConfig();
  reply.clearCookie(config.cookieName, { path: '/api/auth' });
}

export default async function authRoutes(app: FastifyInstance): Promise<void> {
  app.post<{ Body: LoginBody }>(
    '/login',
    { schema: { body: loginSchema } },
    async (request, reply) => {
      const email = request.body.email.trim().toLowerCase();
      const password = request.body.password;
      const ip = requestIp(request);

      const row = await loadUserByEmail(email);

      if (row === null) {
        await verifyPassword(await getDecoyHash(), password);
        await writeAudit({
          actor: email,
          action: 'auth.login',
          object: `user:${email}`,
          result: 'fail',
          ip,
          detail: { reason: 'unknown_account' },
        });
        throw ApiError.unauthorized('Invalid email or password');
      }

      const storedHash = asString(row.passwordHash);
      const valid = await verifyPassword(storedHash, password);
      if (!valid) {
        await writeAudit({
          actor: email,
          action: 'auth.login',
          object: `user:${email}`,
          result: 'fail',
          ip,
          detail: { reason: 'bad_password' },
        });
        throw ApiError.unauthorized('Invalid email or password');
      }

      if (row.isActive === false) {
        await writeAudit({
          actor: email,
          action: 'auth.login',
          object: `user:${email}`,
          result: 'fail',
          ip,
          detail: { reason: 'inactive' },
        });
        throw new ApiError(403, 'forbidden', 'This account is deactivated');
      }

      const userId = String(row.id);
      const role = asString(row.role, 'viewer');
      const teamId = asNullableString(row.teamId);

      const token = await signAccessToken({
        sub: userId,
        email: asString(row.email, email),
        name: asString(row.name, email),
        role: role === 'admin' || role === 'operator' || role === 'developer' ? role : 'viewer',
        teamId,
      });
      const refresh = await issueRefreshToken(userId);

      try {
        await db.update(users).set({ lastLoginAt: new Date() }).where(eq(users.id, userId));
      } catch {
        // Non-fatal: a failed timestamp update must not block a valid login.
      }

      setRefreshCookie(reply, refresh.token);

      await writeAudit({
        actor: asString(row.email, email),
        action: 'auth.login',
        object: `user:${userId}`,
        result: 'ok',
        ip,
        detail: { role },
      });

      return reply.send({
        token,
        refresh: refresh.token,
        user: publicUser(row),
      });
    },
  );

  app.post<{ Body: RefreshBody }>(
    '/refresh',
    { schema: { body: refreshSchema } },
    async (request, reply) => {
      const config = getConfig();
      const body: RefreshBody | undefined = request.body;
      const cookieToken = request.cookies[config.cookieName];
      const raw = body?.refresh ?? (typeof cookieToken === 'string' ? cookieToken : undefined);

      if (raw === undefined || raw === '') {
        throw ApiError.unauthorized('Missing refresh token');
      }

      const rotated = await rotateRefreshToken(raw);
      if (rotated === null) {
        clearRefreshCookie(reply);
        await writeAudit({
          actor: 'anonymous',
          action: 'auth.refresh',
          object: 'session',
          result: 'fail',
          ip: requestIp(request),
          detail: { reason: 'invalid_or_revoked' },
        });
        throw ApiError.unauthorized('Refresh token is invalid, revoked or expired');
      }

      const row = await loadUserById(rotated.userId);
      if (row === null || row.isActive === false) {
        clearRefreshCookie(reply);
        throw ApiError.unauthorized('Account is no longer active');
      }

      const role = asString(row.role, 'viewer');
      const token = await signAccessToken({
        sub: String(row.id),
        email: asString(row.email),
        name: asString(row.name),
        role: role === 'admin' || role === 'operator' || role === 'developer' ? role : 'viewer',
        teamId: asNullableString(row.teamId),
      });

      setRefreshCookie(reply, rotated.token);
      return reply.send({ token, refresh: rotated.token });
    },
  );

  app.post('/logout', async (request, reply) => {
    const config = getConfig();
    const cookieToken = request.cookies[config.cookieName];
    const body = asRecord(request.body);
    const fromBody = body['refresh'];
    const raw =
      typeof fromBody === 'string' && fromBody !== ''
        ? fromBody
        : typeof cookieToken === 'string'
          ? cookieToken
          : null;

    // Best-effort actor for the audit row — logout must work with an expired JWT.
    let actor = 'anonymous';
    const header = request.headers.authorization;
    if (typeof header === 'string' && header.startsWith('Bearer ')) {
      try {
        actor = (await verifyAccessToken(header.slice(7).trim())).email;
      } catch {
        /* expired token: audit as anonymous */
      }
    }

    if (raw !== null) {
      const revoked = await revokeRefreshToken(raw);
      await writeAudit({
        actor,
        action: 'auth.logout',
        object: 'session',
        result: revoked ? 'ok' : 'fail',
        ip: requestIp(request),
        detail: revoked ? undefined : { reason: 'token_not_found' },
      });
    }

    clearRefreshCookie(reply);
    return reply.code(204).send();
  });

  app.get('/me', { preHandler: authenticate }, async (request, reply) => {
    const user = currentUser(request);

    let teamList: { id: string; name: string }[] = [];
    if (user.teamId !== null) {
      try {
        const rows = await db
          .select({ id: teams.id, name: teams.name })
          .from(teams)
          .where(eq(teams.id, user.teamId))
          .limit(1);
        teamList = rows.map((row) => ({ id: String(row.id), name: asString(row.name) }));
      } catch (err) {
        // /me must stay usable even if the teams table is briefly unavailable.
        auditAsync({
          actor: user.email,
          action: 'auth.me',
          object: `user:${user.id}`,
          result: 'fail',
          ip: requestIp(request),
          detail: { error: errorMessage(err) },
        });
      }
    }

    return reply.send({
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      teams: teamList,
    });
  });
}
