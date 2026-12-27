# OMNITRIX — Control API

Fastify 5 · TypeScript 5.6 (strict) · Drizzle ORM · PostgreSQL 16

The control plane behind the OMNITRIX dashboard. It is the **only** process that
holds backend credentials: Traefik terminates TLS, the Next.js app calls this API
over the internal Docker network, and this API talks to LiteLLM, Prometheus and
the four LXD nodes. Nothing else in the stack gets the LiteLLM master key or the
LXD client certificate.

```
web (Next.js BFF) ──▶ api :8080 ──▶ LiteLLM  192.168.1.20:4000
                                  ├▶ Prometheus 192.168.1.25:9090
                                  ├▶ LXD node1-3 (mTLS :8443)
                                  ├▶ LXD node4 (ssh amd@192.168.1.12 lxc …)
                                  └▶ Postgres 16 (omnitrix_platform)
```

---

## Quick start

```bash
cd platform/api
npm install
export DATABASE_URL='postgres://omnitrix:***@localhost:5433/omnitrix_platform'
export JWT_SECRET="$(openssl rand -hex 32)"
export LITELLM_MASTER_KEY='sk-…'
npm run dev            # tsx watch, listens on :8080
npm run typecheck      # tsc --noEmit (strict + noUnusedLocals)
npm run build          # typecheck, then esbuild -> dist/server.js
npm start              # node dist/server.js (what the Dockerfile runs)
```

Node >= 20.11. `argon2` is a native module: if no prebuilt binary matches the
host, install `python3`/`make`/`g++` or approve its install script
(`npm install-scripts approve argon2`).

`npm run build` bundles `src/` **and** `platform/db/schema.ts` (via `src/db.ts`)
into `dist/server.js`; third-party packages stay external
(`--packages=external`), so `node_modules` must be present at runtime — exactly
what the multi-stage Dockerfile does.

> **Docker build context.** `api/Dockerfile` assumes `build.context: ./api`, but
> `src/db.ts` imports `../db/schema.ts`, which lives one directory up. For the
> image to build, docker-compose must use the **platform root** as context
> (`context: ..`, `dockerfile: api/Dockerfile`) with the `COPY` paths adjusted,
> or the compose step must stage `db/schema.ts` into the API context. See
> [Database contract](#database-contract).

---

## Environment

Read once at boot by `src/config.ts`, validated together, then the process exits
with a single readable error listing **all** problems (never a partial start).

| Variable | Required | Default | Notes |
|---|---|---|---|
| `DATABASE_URL` | yes | — | must start with `postgres://` |
| `JWT_SECRET` | yes | — | **>= 32 chars**, else boot fails |
| `JWT_TTL` | no | `900` | access-token seconds (15 min) |
| `REFRESH_TTL` | no | `604800` | refresh-token seconds (7 days) |
| `LITELLM_URL` | no | `http://192.168.1.20:4000` | |
| `LITELLM_MASTER_KEY` | yes | — | never returned to a client, never logged |
| `PROMETHEUS_URL` | no | `http://192.168.1.25:9090` | |
| `LXD_CERT` | no | `/etc/omnitrix/lxd-client.crt` | client certificate |
| `LXD_KEY` | no | `/etc/omnitrix/lxd-client.key` | client key |
| `AUDIT_DIR` | no | `/var/lib/omnitrix/audit` | reserved for the daily JSONL job |
| `CORS_ORIGIN` | no | `http://192.168.1.25` | comma-separated allow-list |

Optional extensions (not in CONTRACTS §B):

| Variable | Default | Notes |
|---|---|---|
| `HOST` / `PORT` | `0.0.0.0` / `8080` | |
| `LOG_LEVEL` | `info` | pino level |
| `NODE_ENV` | `production` | |
| `DB_POOL_MAX` | `10` | |
| `COOKIE_SECURE` | auto | auto = true only when every `CORS_ORIGIN` is `https://`; the LAN origin is plain http, so the default is `false` |
| `LITELLM_TIMEOUT_MS` | `10000` | hard timeout per call |
| `SPEND_LOG_LIMIT` | `1000` | rows pulled from `/spend/logs` per refresh |
| `PROMETHEUS_TIMEOUT_MS` | `10000` | |
| `LXD_TIMEOUT_MS` | `8000` | per node |
| `LXD_IMAGE` | `ubuntu:24.04` | image alias for new instances |
| `LXD_NODES` | built-in | JSON override of the node/transport list |
| `SOVEREIGN_JURISDICTION` | `ID` | shown on the sovereign screen |

LXD transports are fixed in `config.ts`: node1 `https://10.15.47.1:8443`,
node2 `192.168.1.11`, node3 `192.168.1.13` over mTLS; node4
`192.168.1.12` over `ssh amd@…` because its API answers `auth=untrusted` for our
certificate.

---

## Authentication

* **Access token** — JWT HS256, 15 min (`JWT_TTL`), issuer `omnitrix`, audience
  `omnitrix-api`, claims `sub/email/name/role/tid/typ`.
* **Refresh token** — 32 random bytes (base64url), 7 days, stored **only as a
  SHA-256 hash** in `refresh_tokens`. Rotated on every use (old row gets
  `revoked = true`), revoked on logout. Sent as an `HttpOnly`, `SameSite=Lax`
  cookie scoped to `/api/auth` **and** returned in the body as `refresh`.
* **Reuse of a rotated token** → 401 (there is no token-family column in the
  schema, so reuse simply fails rather than revoking the family).
* Passwords: **argon2id**, m=19456 KiB, t=2, p=1 (~50 ms per hash).
* Unknown e-mail still burns a real argon2 verify against a decoy hash, so login
  timing does not enumerate accounts.
* Roles and `is_active` are re-read from Postgres with a **60 s cache**, so
  deactivating a user takes effect well inside the 15 min token lifetime. If the
  database is unreachable the last cached copy is used; with no cache the request
  fails **503**, never 200.

```
POST /api/auth/login    {email,password} → {token, refresh, user:{id,email,name,role}}   + Set-Cookie
POST /api/auth/refresh  cookie or {refresh} → {token, refresh}                           + Set-Cookie
POST /api/auth/logout   → 204 (revokes + clears cookie; works with an expired access token)
GET  /api/auth/me       → {id,email,name,role,teams:[{id,name}]}
```

---

## RBAC

Four roles, highest first: **admin > operator > developer > viewer**. Routes are
guarded by *permissions*, not raw role lists, and the matrix lives in exactly one
place (`src/auth/rbac.ts` → `PERMISSIONS`). `admin` always passes.

| Permission | admin | operator | developer | viewer | Used by |
|---|:--:|:--:|:--:|:--:|---|
| `fleet:read` | ✓ | ✓ | ✓ | ✓ | `GET /api/fleet`, `/:node` |
| `fleet:refresh` | ✓ | ✓ | — | — | `POST /api/fleet/:node/refresh` |
| `tokens:read` | ✓ | ✓ | ✓ | ✓ | all `/api/tokens/*` |
| `models:read` | ✓ | ✓ | ✓ | ✓ | `GET /api/models` |
| `models:write` | ✓ | ✓ | — | — | `POST`/`DELETE /api/models` |
| `keys:read` | ✓ | ✓ | ✓ | ✓ | `GET /api/keys` |
| `keys:write` | ✓ | ✓ | ✓ * | — | `POST /api/keys`, `/:id/block`, `DELETE` |
| `users:read` | ✓ | ✓ | ✓ | ✓ | `GET /api/users` |
| `users:write` | ✓ | — | — | — | `POST`/`PATCH /api/users` |
| `teams:read` | ✓ | ✓ | ✓ | ✓ | `GET /api/teams` |
| `audit:read` | ✓ | ✓ | ✓ | ✓ | `GET /api/audit`, `/export` |
| `deploy:read` | ✓ | ✓ | ✓ | ✓ | preflight, `GET /api/deploy/:id` |
| `deploy:write` | ✓ | ✓ | — | — | `POST /api/deploy` |
| `sovereign:read` | ✓ | ✓ | ✓ | ✓ | `/api/sovereign/*` |

\* **developer is team-scoped**: they may only see keys whose `api_keys.team_id`
equals their own team, may only issue keys for that team, and may only block or
delete those keys (`canManageKey()`). A developer without a team can issue no
keys at all.

Extra guard rails on `PATCH /api/users/:id`: you cannot change your own role, and
the last active admin cannot be demoted or deactivated (409).

A denied request is written to `audit_events` as `rbac.denied` with the actor,
path and role.

---

## Endpoints

All under `/api`. `Authorization: Bearer <access token>` except `/api/health*`
and the three public auth routes. Bodies are validated with Fastify JSON schemas
(`additionalProperties: false`, so unknown fields are rejected with 400).

### Fleet
```
GET  /api/fleet                → Node[]
GET  /api/fleet/:node          → Node            404 if unknown
POST /api/fleet/:node/refresh  → Node            bypasses the 5 s cache, audited
```
`Node` as in CONTRACTS §C, plus an optional `error` string. Units: `ram_*`,
`gpu_*`, `storage_*` in **GiB**, `power_w` in **W**, `cpu_pct` 0-100.
Sources: Postgres (identity) + LXD (instances) + Prometheus (usage). A node whose
LXD or metrics source fails is still returned with `status: 'warn'` (or
`'offline'` when both fail) and an `error` — one dead node never empties the grid.
`POST /refresh` is the only fleet mutation and is audited.

### Token traffic (aggregated from `/spend/logs`)
```
GET /api/tokens/summary?range=1h|24h|7d      → {requests,tokens_in,tokens_out,spend,latency_p50,latency_p95}
GET /api/tokens/timeseries?range=…&bucket=5m → {bucket,range,points:[{t,model,tokens_in,tokens_out}]}
GET /api/tokens/by-model?range=…             → [{model,requests,tokens,spend}]
GET /api/tokens/by-key?range=…               → [{key_alias,requests,tokens,spend}]
GET /api/tokens/requests?limit=20            → SpendRow[]
GET /api/tokens/window                       → diagnostic: how much of the log window is held  (extension)
```

### Models
```
GET    /api/models        → Model[]
POST   /api/models        {name,provider,api_base?,api_key?,upstream_model?,ctx?,size_gb?,residency?,status?} → 201 Model
DELETE /api/models/:id    → 204
```

### Keys (proxied to LiteLLM, mirrored in Postgres)
```
GET    /api/keys             → KeyRow[]
POST   /api/keys             {alias,models[],team_id?,budget?,budget_duration?,rpm?,duration?} → 201 {key,row}
POST   /api/keys/:id/block   → 200 {ok,id,status}
DELETE /api/keys/:id         → 204
```
`key` appears **once**, in the POST response. Only `litellm_key_id` and the last
four characters are persisted.

### Users & teams
```
GET   /api/users      → UserRow[]
POST  /api/users      {email,role,name?,team_id?,password?} → 201 UserRow (+ initial_password if generated)
PATCH /api/users/:id  {role?,team_id?,name?,is_active?} → UserRow
GET   /api/teams      → [{id,name,budget_usd}]
```

### Audit (append-only)
```
GET /api/audit?limit=50  → AuditEvent[]
GET /api/audit/export    → text/plain JSONL attachment
```

### Deploy
```
GET  /api/deploy/preflight?node=&model=&lan_ip=  → {ok,reasons[]}
POST /api/deploy                                 {node,model,lan_ip,ctx?,port?,flags?} → 201 {deployment_id,status}
GET  /api/deploy/:id                             → {id,status,step,log[],created_at,…}
GET  /api/deploy                                 → last 50 deployments                (extension)
GET  /api/deploy/node/:node                      → reachability probe for the wizard  (extension)
```

### Sovereign
```
GET /api/sovereign/posture   → {jurisdiction,generated_at,pillars:[{key,label,status,evidence}]}
GET /api/sovereign/residency → [{model,location,jurisdiction,egress}]
```

### Health
```
GET /api/health      → {status,db,litellm,prometheus,version,detail}   200 ok/degraded · 503 fail
GET /api/health/live → {status,version}                                no upstream calls  (extension)
```
`status` is `ok` only when all three dependencies answer; `degraded` while the
database is up but an upstream is not; `fail` (503) when Postgres is gone —
which is what Traefik's health check consumes.

**Status-code conventions:** `201` for creates, `204` for deletes, `400` for
schema violations, `401`/`403` for auth, `404` unknown object, `409` conflict,
`422` when deploy preflight rejects, `501` for enterprise-only LiteLLM calls,
`503` when an upstream is unreachable.

---

## Token analytics

This LiteLLM build is **OSS**, so there is no spend-report endpoint. Every number
is aggregated in-process from `GET /spend/logs`:

* rows are filtered by `startTime >= now - range`;
* `summary` sums tokens/spend and computes p50/p95 by nearest-rank over
  `request_duration_ms`;
* `timeseries` buckets to `5m` for `1h`/`24h` and `1h` for `7d` (override with
  `&bucket=`), grouped per `(bucket, model)`;
* `by-key` resolves `api_key` → `key_alias` through a cached `/key/list` map;
  `litellm_proxy_master_key` maps to the alias **`master`**;
* results are cached **30 s** in-process (the raw log page has its own 30 s
  cache, so five dashboard widgets cost one upstream call).

`GET /api/tokens/window` reports whether the log window is saturated: if it
returns `rows >= limit`, a 7d total is a lower bound — raise `SPEND_LOG_LIMIT` or
roll up into `spend_rollup`.

---

## Deploy

`POST /api/deploy` runs preflight, inserts a row with `status: 'queued'` and
returns immediately; a background task then drives LXD and appends to
`deployments.log` (jsonb, read-modify via `||` so lines are never lost).

Preflight checks, all reported together in `reasons[]`:

1. node known and reachable (LXD answers, node not `offline`);
2. model exists in the catalogue and fits node RAM (`size_gb + 2 GiB overhead`
   vs free RAM) — unknown size or missing metrics fail closed;
3. `lan_ip` is not a node management address, not reserved by an active
   deployment, and not in use by a running instance.

Statuses: `queued → preflight → creating → starting → running`, or `failed`.

### Deploy limitations (read before using on a real node)

* **cloud-init is not rendered.** The runner creates and starts a plain
  `LXD_IMAGE` instance and records that in the log. The model server (vLLM /
  llama.cpp), weights, and the `/v1/models` health check must be configured by
  hand, after which the endpoint is registered through `POST /api/models`.
* `running` therefore means **the instance is up**, not that the model serves.
* On node4 (ssh transport) the instance is created with `lxc launch`, which is
  synchronous — no LXD operation id is waited on.
* One deployment runner per process (`running` set); there is no queue/worker
  recovery if the API restarts mid-deploy — the row stays at its last step.

---

## Upstream failure behaviour

Every client has a hard timeout (LiteLLM 10 s, Prometheus 10 s, LXD 8 s) and maps
failures instead of throwing raw errors:

| Situation | Result |
|---|---|
| LiteLLM / Prometheus / Postgres unreachable or timing out | `503 {error:{code:"upstream_unavailable"}}` |
| LiteLLM rejects the master key | `502` — "check LITELLM_MASTER_KEY" |
| LiteLLM 4xx (bad alias, duplicate, size > 100…) | `400` with the upstream message |
| `/organization/*`, `/global/spend/report`, `/spend/report` | `501` — refused inside the client, never called |
| One LXD node down | that node returns `{ok:false,error}`; the fleet stays intact |
| Audit write fails | logged, request still succeeds (audit is never load-bearing) |

The master key is used only for the `Authorization` header. It is redacted from
every error message (`redact()` + `sk-…` scrub), and the structured logger
redacts `authorization`, `cookie` and `set-cookie`.

---

## Database contract

`src/db.ts` is the **only** module that imports the schema, from
`../../db/schema.ts` (i.e. `platform/db/schema.ts`, per STACK-PLAN §5). It
expects these Drizzle exports and column keys:

| Export | Columns used |
|---|---|
| `users` | `id,email,name,passwordHash,role,teamId,isActive,createdAt,lastLoginAt` |
| `teams` | `id,name,budgetUsd` |
| `refreshTokens` | `id,userId,tokenHash,expiresAt,revoked` |
| `models` | `id,name,upstreamModel,provider,sizeGb,ctx,residency,status` |
| `nodes` | `id,host,role,ip,residency,meta` |
| `deployments` | `id,nodeId,modelId,lanIp,ctx,port,flags,status,step,log,createdBy,createdAt,finishedAt` |
| `apiKeys` | `id,alias,litellmKeyId,keySuffix,teamId,models,budgetUsd,rpm,expiresAt,status` |
| `auditEvents` | `id,at,actor,action,object,result,ip,detail` |
| `spendRollup` | reserved (not read/written yet) |

Notes for whoever owns the schema:

* `numeric` columns (`budget_usd`, `size_gb`, `spend_usd`) are written as
  **strings** (Drizzle's default `numeric` mapping) and read back through
  `Number()`. If you declare them `{ mode: 'number' }`, change the four
  `String(...)` call sites in `routes/keys.ts`, `routes/models.ts`.
* `audit_events.id` is treated as `number | string` and stringified for JSON.
* `api_keys.models` is `text[]`.
* If the schema ever moves to `platform/api/db/schema.ts`, change the single
  import specifier in `src/db.ts` and nothing else.
* **Verified against the real schema:** `platform/db/schema.ts` at
  `drizzle-orm ^0.45.4` — `npm run typecheck` passes with no casts beyond the
  deliberate `unknown` coercion helpers.
* **Version lockstep:** both packages must resolve the *same* drizzle-orm. This
  package pins `^0.45.4` and `tsconfig.json` maps `drizzle-orm` / `drizzle-orm/*`
  to its own `node_modules`, so the program has exactly one set of drizzle
  declaration files even though `db/` installs independently. Bumping drizzle in
  one package without the other reintroduces the "separate declarations of a
  private property" type error. Long term, hoist both with npm workspaces from
  `platform/`.
* **Docker still needs `db/` in the build context** — the image only gets what
  the build context contains, and `src/db.ts` imports `../db/schema.ts`.

---

## What is verified vs. structural

Verified against the **live** fleet while writing this (read-only calls):

* LiteLLM: readiness, `/v1/models`, `/model/info`, `/spend/logs?limit=`, `/key/list`,
  `/key/info`, `/user/list`, `/team/list`, `/audit` — all parsed correctly,
  including the real row shape (`startTime` ISO, `request_duration_ms`, hashed
  `api_key`, `litellm_proxy_master_key`). `/key/list?size=` is capped at 100 by
  the proxy and the client now respects that.
* Token aggregation: summary/by-model/by-key/timeseries computed over 22 real
  requests, `master` alias mapping included.
* Prometheus: `/-/healthy`, per-node CPU/RAM/GPU/disk/power queries; fleet rows
  built from real samples (node1-4, GiB conversion, per-node status).
* JWT sign/verify, tamper/expiry/wrong-audience rejection; argon2id hash+verify;
  refresh hashing; password policy.
* RBAC: matrix resolution, admin bypass, developer team scoping.
* HTTP surface: routing, 400 schema errors, 401 for missing/bad tokens, 404
  handler, 204 logout, 503 with JSON when Postgres is down, health aggregation.
* Config fail-fast with aggregated, readable errors.

**Not** exercised — no PostgreSQL and no client certificate were available in the
authoring environment:

* every DB-backed route end to end (login against a real user, refresh rotation,
  keys/users/audit/deploy writes). They are typechecked and follow the queries
  above, but no row has ever round-tripped through Postgres.
* LXD over mTLS (needs `/etc/omnitrix/lxd-client.crt`, which only exists on the
  VM). The unavailable-node path *was* exercised: node1-3 return a clean
  `{ok:false,error}` instead of throwing, node4 fails ssh auth cleanly.
* node4 `lxc launch` over ssh.

---

## Deviations from STACK-PLAN

* **Roles live in Postgres, not LiteLLM.** STACK-PLAN §6 proposed caching roles
  from `/user/info`; CONTRACTS §D puts `role` on `users` and this API treats the
  platform database as authoritative (60 s cache). LiteLLM users are not
  written by this API.
* **No rate limiting here** — Traefik owns it.
* **Daily JSONL export job** to `AUDIT_DIR` is not implemented; `GET /api/audit/export`
  streams JSONL from the table instead (append-only, `INSERT`-only code path).
* **Runtime is the esbuild bundle** (`dist/server.js`), not `tsx`, so the shipped
  Dockerfile works unchanged once the build context includes `db/`.
