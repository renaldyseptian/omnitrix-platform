/**
 * /api/health — the only unauthenticated route.
 *
 * Aggregates Postgres (`SELECT 1`), LiteLLM readiness and Prometheus `/-/healthy`.
 * Returns 200 while the database answers (degraded is still serviceable), 503
 * when the database is gone — which is the signal Traefik's health check needs.
 */

import type { FastifyInstance } from 'fastify';

import { readiness } from '../clients/litellm.js';
import { healthy as prometheusHealthy } from '../clients/prometheus.js';
import { getConfig } from '../config.js';
import { checkDb } from '../db.js';

type ComponentStatus = 'ok' | 'fail';

function statusOf(ok: boolean): ComponentStatus {
  return ok ? 'ok' : 'fail';
}

export default async function healthRoutes(app: FastifyInstance): Promise<void> {
  app.get('/', async (_request, reply) => {
    const [db, litellm, prometheus] = await Promise.all([checkDb(), readiness(), prometheusHealthy()]);

    const overall = !db.ok ? 'fail' : litellm.ok && prometheus.ok ? 'ok' : 'degraded';

    return reply.code(overall === 'fail' ? 503 : 200).send({
      status: overall,
      db: statusOf(db.ok),
      litellm: statusOf(litellm.ok),
      prometheus: statusOf(prometheus.ok),
      version: getConfig().version,
      detail: {
        db: db.detail,
        litellm: litellm.detail,
        prometheus: prometheus.detail,
      },
    });
  });

  // Liveness only — no upstream calls, for container restarts.
  app.get('/live', async (_request, reply) => {
    return reply.send({ status: 'ok', version: getConfig().version });
  });
}
