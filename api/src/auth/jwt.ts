/**
 * Access tokens (JWT, HS256, 15 min) and refresh tokens (opaque, 7 days).
 *
 * Refresh tokens are 32 random bytes handed to the client once. Only their
 * SHA-256 hash is stored in `refresh_tokens`, so a database dump cannot be
 * replayed. Every use rotates the token; the previous row is marked revoked.
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';

import { and, eq, gt } from 'drizzle-orm';
import { SignJWT, jwtVerify } from 'jose';

import { getConfig } from '../config.js';
import { db, refreshTokens } from '../db.js';
import { ApiError, UpstreamError, errorMessage } from '../lib/errors.js';
import { isRole, type Role } from './rbac.js';

export const JWT_ISSUER = 'omnitrix';
export const JWT_AUDIENCE = 'omnitrix-api';

export interface AccessClaims {
  readonly sub: string;
  readonly email: string;
  readonly name: string;
  readonly role: Role;
  readonly teamId: string | null;
}

export interface IssuedRefreshToken {
  readonly token: string;
  readonly expiresAt: Date;
}

export interface RotatedRefreshToken extends IssuedRefreshToken {
  readonly userId: string;
}

interface JwtPayloadShape {
  email?: unknown;
  name?: unknown;
  role?: unknown;
  tid?: unknown;
}

let cachedKey: { secret: string; key: Uint8Array } | null = null;

function signingKey(): Uint8Array {
  const { jwtSecret } = getConfig();
  if (cachedKey === null || cachedKey.secret !== jwtSecret) {
    cachedKey = { secret: jwtSecret, key: new TextEncoder().encode(jwtSecret) };
  }
  return cachedKey.key;
}

export async function signAccessToken(claims: AccessClaims): Promise<string> {
  const config = getConfig();
  const now = Math.floor(Date.now() / 1000);

  return new SignJWT({
    email: claims.email,
    name: claims.name,
    role: claims.role,
    tid: claims.teamId,
    typ: 'access',
  })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(claims.sub)
    .setIssuer(JWT_ISSUER)
    .setAudience(JWT_AUDIENCE)
    .setJti(randomUUID())
    .setIssuedAt(now)
    .setExpirationTime(now + config.accessTtlSec)
    .sign(signingKey());
}

export async function verifyAccessToken(token: string): Promise<AccessClaims> {
  let payload: JwtPayloadShape & { sub?: string; typ?: unknown };
  try {
    const verified = await jwtVerify<JwtPayloadShape & { typ?: unknown }>(token, signingKey(), {
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
      algorithms: ['HS256'],
      clockTolerance: 5,
    });
    payload = verified.payload;
  } catch {
    throw ApiError.unauthorized('Invalid or expired access token');
  }

  if (payload.typ !== 'access') throw ApiError.unauthorized('Wrong token type');
  const sub = payload.sub;
  const role = payload.role;
  if (typeof sub !== 'string' || sub === '' || !isRole(role)) {
    throw ApiError.unauthorized('Malformed access token');
  }

  const teamId = typeof payload.tid === 'string' && payload.tid !== '' ? payload.tid : null;

  return {
    sub,
    email: typeof payload.email === 'string' ? payload.email : '',
    name: typeof payload.name === 'string' ? payload.name : '',
    role,
    teamId,
  };
}

/* ------------------------------------------------------------------ */
/* refresh tokens                                                      */
/* ------------------------------------------------------------------ */

export function hashRefreshToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

function newRefreshToken(): { token: string; hash: string; expiresAt: Date } {
  const config = getConfig();
  const token = randomBytes(32).toString('base64url');
  return {
    token,
    hash: hashRefreshToken(token),
    expiresAt: new Date(Date.now() + config.refreshTtlSec * 1000),
  };
}

export async function issueRefreshToken(userId: string): Promise<IssuedRefreshToken> {
  const minted = newRefreshToken();
  try {
    await db.insert(refreshTokens).values({
      userId,
      tokenHash: minted.hash,
      expiresAt: minted.expiresAt,
    });
  } catch (err) {
    throw new UpstreamError('database', `Could not persist refresh token: ${errorMessage(err)}`);
  }
  return { token: minted.token, expiresAt: minted.expiresAt };
}

/**
 * Validate + rotate. Returns null when the token is unknown, revoked or expired
 * — callers answer 401 without leaking which of the three it was.
 */
export async function rotateRefreshToken(rawToken: string): Promise<RotatedRefreshToken | null> {
  const hash = hashRefreshToken(rawToken);

  try {
    return await db.transaction(async (tx) => {
      const rows = await tx
        .select({
          id: refreshTokens.id,
          userId: refreshTokens.userId,
          expiresAt: refreshTokens.expiresAt,
        })
        .from(refreshTokens)
        .where(
          and(
            eq(refreshTokens.tokenHash, hash),
            eq(refreshTokens.revoked, false),
            gt(refreshTokens.expiresAt, new Date()),
          ),
        )
        .limit(1);

      const row = rows[0];
      if (row === undefined) return null;

      await tx.update(refreshTokens).set({ revoked: true }).where(eq(refreshTokens.id, row.id));

      const minted = newRefreshToken();
      await tx.insert(refreshTokens).values({
        userId: row.userId,
        tokenHash: minted.hash,
        expiresAt: minted.expiresAt,
      });

      return { userId: row.userId, token: minted.token, expiresAt: minted.expiresAt };
    });
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new UpstreamError('database', `Refresh failed: ${errorMessage(err)}`);
  }
}

export async function revokeRefreshToken(rawToken: string): Promise<boolean> {
  try {
    const result = await db
      .update(refreshTokens)
      .set({ revoked: true })
      .where(and(eq(refreshTokens.tokenHash, hashRefreshToken(rawToken)), eq(refreshTokens.revoked, false)))
      .returning({ id: refreshTokens.id });
    return result.length > 0;
  } catch (err) {
    throw new UpstreamError('database', `Logout failed: ${errorMessage(err)}`);
  }
}

export async function revokeAllRefreshTokens(userId: string): Promise<number> {
  const result = await db
    .update(refreshTokens)
    .set({ revoked: true })
    .where(and(eq(refreshTokens.userId, userId), eq(refreshTokens.revoked, false)))
    .returning({ id: refreshTokens.id });
  return result.length;
}
