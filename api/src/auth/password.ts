/**
 * Password hashing — argon2id only.
 *
 * Parameters follow OWASP's argon2id baseline (19 MiB, t=2, p=1): ~50 ms per
 * hash on the control VM, enough to make offline cracking expensive without
 * making login feel slow.
 */

import { randomBytes } from 'node:crypto';

import argon2 from 'argon2';

import { ApiError } from '../lib/errors.js';

const ARGON2_OPTIONS = {
  type: argon2.argon2id,
  memoryCost: 19_456, // 19 MiB
  timeCost: 2,
  parallelism: 1,
} as const;

export const MIN_PASSWORD_LENGTH = 12;
export const MAX_PASSWORD_LENGTH = 256;

export async function hashPassword(plain: string): Promise<string> {
  return argon2.hash(plain, ARGON2_OPTIONS);
}

/** Constant-time verify. Any malformed hash is a failed verify, never a throw. */
export async function verifyPassword(hash: string, plain: string): Promise<boolean> {
  if (!hash || !plain) return false;
  try {
    return await argon2.verify(hash, plain);
  } catch {
    return false;
  }
}

export function assertPasswordPolicy(password: string): void {
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw ApiError.badRequest(`password must be at least ${MIN_PASSWORD_LENGTH} characters`);
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    throw ApiError.badRequest(`password must be at most ${MAX_PASSWORD_LENGTH} characters`);
  }
}

/** Random, unguessable initial password for admin-provisioned accounts. */
export function generateInitialPassword(): string {
  return randomBytes(18).toString('base64url');
}
