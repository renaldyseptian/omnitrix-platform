/**
 * /api/users and /api/teams — identity administration.
 *
 * Users are created by an admin with either an explicit password (>= 12 chars)
 * or a generated one, returned exactly once as `initial_password`. Roles are
 * platform-owned (see auth/rbac.ts); this API never writes to LiteLLM users.
 */

import { and, eq, ne, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';

import { hashPassword, assertPasswordPolicy, generateInitialPassword } from '../auth/password.js';
import {
  ROLES,
  currentUser,
  invalidateUserCache,
  requirePermission,
  type Role,
} from '../auth/rbac.js';
import { db, teams, users } from '../db.js';
import { auditFailure, auditMutation } from '../lib/audit.js';
import { ApiError, UpstreamError, asNullableNumber, asNullableString, asString, errorMessage } from '../lib/errors.js';

export interface UserRow {
  readonly id: string;
  readonly email: string;
  readonly name: string;
  readonly role: Role;
  readonly team_id: string | null;
  readonly is_active: boolean;
  readonly created_at: string | null;
  readonly last_login_at: string | null;
}

export interface TeamRow {
  readonly id: string;
  readonly name: string;
  readonly budget_usd: number | null;
}

const createUserSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['email', 'role'],
  properties: {
    email: {
      type: 'string',
      minLength: 3,
      maxLength: 254,
      pattern: '^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$',
    },
    role: { type: 'string', enum: ROLES },
    name: { type: 'string', minLength: 1, maxLength: 120 },
    team_id: { type: 'string', maxLength: 64 },
    password: { type: 'string', minLength: 12, maxLength: 256 },
  },
} as const;

const updateUserSchema = {
  type: 'object',
  additionalProperties: false,
  minProperties: 1,
  properties: {
    role: { type: 'string', enum: ROLES },
    team_id: { type: ['string', 'null'], maxLength: 64 },
    name: { type: 'string', minLength: 1, maxLength: 120 },
    is_active: { type: 'boolean' },
  },
} as const;

interface CreateUserBody {
  email: string;
  role: Role;
  name?: string;
  team_id?: string;
  password?: string;
}

interface UpdateUserBody {
  role?: Role;
  team_id?: string | null;
  name?: string;
  is_active?: boolean;
}

interface UserSelectRow {
  readonly id: unknown;
  readonly email: unknown;
  readonly name: unknown;
  readonly role: unknown;
  readonly teamId: unknown;
  readonly isActive: unknown;
  readonly createdAt: unknown;
  readonly lastLoginAt: unknown;
}

function asIso(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string' && value !== '') {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
  }
  return null;
}

function toUserRow(row: UserSelectRow): UserRow {
  const role = asString(row.role, 'viewer');
  return {
    id: String(row.id),
    email: asString(row.email),
    name: asString(row.name),
    role: (ROLES as readonly string[]).includes(role) ? (role as Role) : 'viewer',
    team_id: asNullableString(row.teamId),
    is_active: row.isActive !== false,
    created_at: asIso(row.createdAt),
    last_login_at: asIso(row.lastLoginAt),
  };
}

const USER_COLUMNS = {
  id: users.id,
  email: users.email,
  name: users.name,
  role: users.role,
  teamId: users.teamId,
  isActive: users.isActive,
  createdAt: users.createdAt,
  lastLoginAt: users.lastLoginAt,
} as const;

async function countActiveAdmins(excludeUserId: string): Promise<number> {
  const rows = await db
    .select({ total: sql<number>`count(*)::int` })
    .from(users)
    .where(and(eq(users.role, 'admin'), eq(users.isActive, true), ne(users.id, excludeUserId)));
  return asNullableNumber(rows[0]?.total) ?? 0;
}

export default async function userRoutes(app: FastifyInstance): Promise<void> {
  app.get('/', { preHandler: requirePermission('users:read') }, async (_request, reply) => {
    const rows = await db.select(USER_COLUMNS).from(users).orderBy(users.email);
    return reply.send(rows.map(toUserRow));
  });

  app.post<{ Body: CreateUserBody }>(
    '/',
    { schema: { body: createUserSchema }, preHandler: requirePermission('users:write') },
    async (request, reply) => {
      const body = request.body;
      const email = body.email.trim().toLowerCase();
      const name = body.name?.trim() ?? email.split('@')[0] ?? email;

      const existing = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.email, email))
        .limit(1);
      if (existing.length > 0) throw ApiError.conflict(`A user with email "${email}" already exists`);

      if (body.team_id !== undefined) {
        const teamRows = await db
          .select({ id: teams.id })
          .from(teams)
          .where(eq(teams.id, body.team_id))
          .limit(1);
        if (teamRows.length === 0) throw ApiError.badRequest(`Unknown team "${body.team_id}"`);
      }

      let initialPassword: string | null = null;
      let password = body.password;
      if (password === undefined) {
        initialPassword = generateInitialPassword();
        password = initialPassword;
      } else {
        assertPasswordPolicy(password);
      }

      let passwordHash: string;
      try {
        passwordHash = await hashPassword(password);
      } catch (err) {
        throw new UpstreamError('database', `Password hashing failed: ${errorMessage(err)}`, 500);
      }

      try {
        const inserted = await db
          .insert(users)
          .values({
            email,
            name,
            passwordHash,
            role: body.role,
            teamId: body.team_id ?? null,
            isActive: true,
          })
          .returning(USER_COLUMNS);

        const row = inserted[0];
        if (row === undefined) throw new ApiError(500, 'internal', 'User row was not created');

        await auditMutation(request, 'user.create', `user:${email}`, {
          role: body.role,
          team_id: body.team_id ?? null,
          generated_password: initialPassword !== null,
        });

        return reply.code(201).send({
          ...toUserRow(row),
          ...(initialPassword === null ? {} : { initial_password: initialPassword }),
        });
      } catch (err) {
        await auditFailure(request, 'user.create', `user:${email}`, { error: errorMessage(err) });
        if (err instanceof ApiError) throw err;
        throw new UpstreamError('database', `Could not create user: ${errorMessage(err)}`, 500);
      }
    },
  );

  app.patch<{ Params: { id: string }; Body: UpdateUserBody }>(
    '/:id',
    { schema: { body: updateUserSchema }, preHandler: requirePermission('users:write') },
    async (request, reply) => {
      const actor = currentUser(request);
      const targetId = request.params.id;
      const body = request.body;

      const existingRows = await db
        .select(USER_COLUMNS)
        .from(users)
        .where(eq(users.id, targetId))
        .limit(1);
      const existing = existingRows[0];
      if (existing === undefined) throw ApiError.notFound(`Unknown user "${targetId}"`);

      const existingRole = asString(existing.role, 'viewer');

      // Guard rail: never let the last active admin demote or deactivate themselves.
      const losingAdmin =
        existingRole === 'admin' &&
        ((body.role !== undefined && body.role !== 'admin') || body.is_active === false);
      if (losingAdmin && (await countActiveAdmins(targetId)) === 0) {
        throw ApiError.conflict('Refusing to remove the last active administrator');
      }

      if (body.role !== undefined && body.role !== 'admin' && targetId === actor.id) {
        throw ApiError.conflict('You cannot change your own role');
      }

      if (body.team_id !== undefined && body.team_id !== null) {
        const teamRows = await db
          .select({ id: teams.id })
          .from(teams)
          .where(eq(teams.id, body.team_id))
          .limit(1);
        if (teamRows.length === 0) throw ApiError.badRequest(`Unknown team "${body.team_id}"`);
      }

      const patch: Record<string, unknown> = {};
      if (body.role !== undefined) patch['role'] = body.role;
      if (body.team_id !== undefined) patch['teamId'] = body.team_id;
      if (body.name !== undefined) patch['name'] = body.name.trim();
      if (body.is_active !== undefined) patch['isActive'] = body.is_active;

      try {
        const updated = await db.update(users).set(patch).where(eq(users.id, targetId)).returning(USER_COLUMNS);
        const row = updated[0];
        if (row === undefined) throw ApiError.notFound(`Unknown user "${targetId}"`);

        invalidateUserCache(targetId);

        await auditMutation(request, 'user.update', `user:${asString(row.email)}`, {
          changes: body,
        });

        return reply.send(toUserRow(row));
      } catch (err) {
        await auditFailure(request, 'user.update', `user:${targetId}`, { error: errorMessage(err) });
        if (err instanceof ApiError) throw err;
        throw new UpstreamError('database', `Could not update user: ${errorMessage(err)}`, 500);
      }
    },
  );
}

export async function teamRoutes(app: FastifyInstance): Promise<void> {
  app.get('/', { preHandler: requirePermission('teams:read') }, async (_request, reply) => {
    const rows = await db
      .select({ id: teams.id, name: teams.name, budgetUsd: teams.budgetUsd })
      .from(teams)
      .orderBy(teams.name);

    const payload: TeamRow[] = rows.map((row) => ({
      id: String(row.id),
      name: asString(row.name),
      budget_usd: asNullableNumber(row.budgetUsd),
    }));
    return reply.send(payload);
  });
}
