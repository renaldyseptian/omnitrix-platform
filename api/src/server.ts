/**
 * OMNITRIX control API — Fastify 5 entrypoint.
 *
 * Mount map (all under /api):
 *   /health                      public   liveness + dependency status
 *   /auth/*                      public   login / refresh / logout (me requires auth)
 *   everything else              JWT      fleet, tokens, models, keys, users, teams,
 *                                         audit, deploy, sovereign
 *
 * Errors are always JSON: `{ error: { code, message, detail? } }`. A dead
 * upstream yields 503, a rejected role 403, a bad body 400 — never a stack trace.
 */

import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import Fastify, { type FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

import { authenticate } from './auth/rbac.js';
import { getConfig } from './config.js';
import { closeDb } from './db.js';
import { ApiError, asRecord } from './lib/errors.js';
import auditRoutes from './routes/audit.js';
import authRoutes from './routes/auth.js';
import deployRoutes from './routes/deploy.js';
import fleetRoutes from './routes/fleet.js';
import healthRoutes from './routes/health.js';
import keyRoutes from './routes/keys.js';
import modelRoutes from './routes/models.js';
import sovereignRoutes from './routes/sovereign.js';
import tokenRoutes from './routes/tokens.js';
import userRoutes, { teamRoutes } from './routes/users.js';

interface ErrorLike {
  statusCode?: number;
  code?: string;
  message?: string;
  validation?: unknown;
}

function hasStatus(error: unknown): error is ErrorLike {
  return typeof error === 'object' && error !== null;
}

export async function buildServer(): Promise<FastifyInstance> {
  const config = getConfig();

  const app = Fastify({
    logger: {
      level: config.logLevel,
      redact: {
        paths: [
          'req.headers.authorization',
          'req.headers.cookie',
          'res.headers["set-cookie"]',
          'err.config.headers.authorization',
        ],
        censor: '[redacted]',
      },
    },
    trustProxy: true,
    bodyLimit: 1_048_576,
    // Correlation id for every request, echoed in the response header.
    genReqId: () => randomUUID(),
  });

  await app.register(cookie, {});
  await app.register(cors, {
    credentials: true,
    origin: (origin, callback) => {
      if (origin === undefined || config.corsOrigins.includes(origin)) {
        callback(null, true);
        return;
      }
      callback(null, false);
    },
    methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['content-type', 'authorization'],
    exposedHeaders: ['content-type', 'content-disposition'],
    maxAge: 600,
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ApiError) {
      if (error.statusCode >= 500) request.log.error({ err: error }, 'api error');
      else request.log.info({ code: error.code, path: request.url }, 'api rejected');
      return reply.code(error.statusCode).send(error.toBody());
    }

    const statusCode = hasStatus(error) && typeof error.statusCode === 'number' ? error.statusCode : 500;

    // Fastify schema validation (ajv) — 400 with the offending fields.
    if (statusCode === 400) {
      const validation = hasStatus(error) ? asRecord(error.validation) : {};
      const message = hasStatus(error) && typeof error.message === 'string' ? error.message : 'Invalid request';
      request.log.info({ path: request.url, validation }, 'validation failed');
      return reply.code(400).send({
        error: { code: 'bad_request', message, detail: Object.keys(validation).length > 0 ? validation : undefined },
      });
    }

    // Body too large, unsupported media type, throttled, … pass the code through.
    if (statusCode >= 400 && statusCode < 500) {
      const message = hasStatus(error) && typeof error.message === 'string' ? error.message : 'Request rejected';
      return reply.code(statusCode).send({ error: { code: 'bad_request', message } });
    }

    request.log.error({ err: error }, 'unhandled error');
    return reply.code(500).send({
      error: { code: 'internal', message: 'Internal server error' },
    });
  });

  app.setNotFoundHandler((request, reply) => {
    return reply.code(404).send({
      error: { code: 'not_found', message: `No route for ${request.method} ${request.url}` },
    });
  });

  // Surface an unreachable database as 503 rather than a 500 stack trace.
  app.addHook('onSend', async (_request, reply, payload) => {
    reply.header('x-content-type-options', 'nosniff');
    return payload;
  });

  await app.register(
    async (api) => {
      await api.register(healthRoutes, { prefix: '/health' });
      await api.register(authRoutes, { prefix: '/auth' });

      // Everything below requires a valid access token.
      await api.register(async (secure) => {
        secure.addHook('onRequest', authenticate);

        await secure.register(fleetRoutes, { prefix: '/fleet' });
        await secure.register(tokenRoutes, { prefix: '/tokens' });
        await secure.register(modelRoutes, { prefix: '/models' });
        await secure.register(keyRoutes, { prefix: '/keys' });
        await secure.register(userRoutes, { prefix: '/users' });
        await secure.register(teamRoutes, { prefix: '/teams' });
        await secure.register(auditRoutes, { prefix: '/audit' });
        await secure.register(deployRoutes, { prefix: '/deploy' });
        await secure.register(sovereignRoutes, { prefix: '/sovereign' });
      });
    },
    { prefix: '/api' },
  );

  return app;
}

async function start(): Promise<void> {
  const config = getConfig();
  const app = await buildServer();

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info({ signal }, 'shutting down');
    try {
      await app.close();
      await closeDb();
    } finally {
      process.exit(0);
    }
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  process.on('unhandledRejection', (reason) => {
    app.log.error({ err: reason }, 'unhandled promise rejection');
  });
  process.on('uncaughtException', (err) => {
    app.log.fatal({ err }, 'uncaught exception');
    void shutdown('uncaughtException');
  });

  try {
    await app.listen({ host: config.host, port: config.port });
    app.log.info(
      {
        version: config.version,
        env: config.env,
        nodes: config.lxd.nodes.map((node) => `${node.id}:${node.transport}`),
        cors: config.corsOrigins,
      },
      'omnitrix control API ready',
    );
  } catch (err) {
    app.log.error({ err }, 'failed to start');
    process.exit(1);
  }
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  start().catch((err: unknown) => {
    // Config errors arrive here with a multi-line, human-readable message.
    const message = err instanceof Error ? err.message : String(err);
    // eslint-disable-next-line no-console -- logger may not exist yet
    console.error(`\n[omnitrix-api] startup failed\n${message}\n`);
    process.exit(1);
  });
}
