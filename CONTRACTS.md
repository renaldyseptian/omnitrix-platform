# KONTRAK KERJA — jangan diubah tanpa koordinasi

Semua agent bekerja terhadap berkas ini. Bila butuh perubahan, tulis di
`CONTRACTS-CHANGES.md`, jangan langsung mengubah antarmuka.

---

## A. Peta port internal (di dalam jaringan docker `omnitrix`)

| Service | Hostname internal | Port |
|---|---|---|
| web | `web` | 3000 |
| api | `api` | 8080 |
| postgres | `postgres` | 5432 |
| traefik | `traefik` | 80 |

Host yang diakses dari `api` (bukan dari web):

| Tujuan | URL |
|---|---|
| LiteLLM | `http://192.168.1.20:4000` |
| Prometheus | `http://192.168.1.25:9090` |
| LXD node1 | `https://10.15.47.1:8443` |
| LXD node2 | `https://192.168.1.11:8443` |
| LXD node3 | `https://192.168.1.13:8443` |
| LXD node4 | `https://192.168.1.12:8443` (untrusted → fallback SSH) |

---

## B. Environment variables

```env
# api
DATABASE_URL=postgres://omnitrix:omnitrix@postgres:5432/omnitrix_platform
JWT_SECRET=<32+ bytes>
JWT_TTL=900
REFRESH_TTL=604800
LITELLM_URL=http://192.168.1.20:4000
LITELLM_MASTER_KEY=sk-omnitrix-2026
PROMETHEUS_URL=http://192.168.1.25:9090
LXD_CERT=/etc/omnitrix/lxd-client.crt
LXD_KEY=/etc/omnitrix/lxd-client.key
AUDIT_DIR=/var/lib/omnitrix/audit
CORS_ORIGIN=http://192.168.1.25

# web
API_BASE_URL=http://api:8080
NEXTAUTH_SECRET=<sama dengan JWT_SECRET>
```

---

## C. Permukaan API (control API)

Semua route di bawah prefix `/api`. Autentikasi: `Authorization: Bearer <jwt>`.

### Auth
```
POST /api/auth/login      {email,password} -> {token, refresh, user:{id,email,name,role}}
POST /api/auth/refresh    cookie refresh    -> {token}
POST /api/auth/logout                        -> 204
GET  /api/auth/me                            -> {id,email,name,role,teams[]}
```

### Fleet
```
GET  /api/fleet                -> Node[]
GET  /api/fleet/:node          -> Node
POST /api/fleet/:node/refresh  -> Node
```
```ts
type Node = {
  id: string; host: string; role: 'control'|'worker'; ip: string;
  cpu_pct: number; ram_used: number; ram_total: number;
  gpu_used: number; gpu_total: number; power_w: number;
  storage_used: number; storage_total: number;
  model: string | null; status: 'ok'|'warn'|'crit'|'offline';
  residency: 'local'|'external';
  instances: { name: string; status: string; ip: string | null }[];
}
```

### Token traffic (dari LiteLLM /spend/logs)
```
GET /api/tokens/summary?range=1h|24h|7d
    -> {requests,tokens_in,tokens_out,spend,latency_p50,latency_p95}
GET /api/tokens/timeseries?range=...&bucket=5m
    -> {points:[{t,model,tokens_in,tokens_out}]}
GET /api/tokens/by-model?range=...   -> [{model,requests,tokens,spend}]
GET /api/tokens/by-key?range=...     -> [{key_alias,requests,tokens,spend}]
GET /api/tokens/requests?limit=20    -> SpendRow[]
```
```ts
type SpendRow = {
  request_id: string; model: string; key_alias: string;
  prompt_tokens: number; completion_tokens: number;
  latency_ms: number; spend: number; at: string;
}
```

### Models
```
GET  /api/models            -> Model[]
POST /api/models            {name,api_base,api_key,provider} -> Model
DELETE /api/models/:id      -> 204
```
```ts
type Model = { id:string; name:string; provider:'local'|'external';
  size_gb?:number; ctx:number; residency:'local'|'external'; status:'ok'|'degraded' }
```

### Keys (proxy ke LiteLLM)
```
GET  /api/keys                 -> KeyRow[]
POST /api/keys                 {alias,team_id?,models[],budget?,budget_duration?,rpm?,duration?} -> {key,row}
POST /api/keys/:id/block       -> 200
DELETE /api/keys/:id           -> 204
```
```ts
type KeyRow = { id:string; alias:string; key_suffix:string; models:string[];
  budget:number|null; spend:number; rpm:number|null; expires_at:string|null;
  status:'active'|'blocked'|'expired' }
```

### Users & teams
```
GET  /api/users                -> UserRow[]
POST /api/users                {email,role,team_id?} -> UserRow
PATCH /api/users/:id           {role?,team_id?} -> UserRow
GET  /api/teams                -> Team[]
```

### Audit
```
GET  /api/audit?limit=50       -> AuditEvent[]
GET  /api/audit/export         -> text/plain JSONL
```
```ts
type AuditEvent = { id:string; at:string; actor:string; action:string;
  object:string; result:'ok'|'fail'; ip:string; detail?:unknown }
```

### Deploy
```
GET  /api/deploy/preflight?node=&model=   -> {ok:boolean,reasons:string[]}
POST /api/deploy                          {node,model,lan_ip,ctx?,port?,flags?} -> {deployment_id,status}
GET  /api/deploy/:id                      -> {id,status,step,log:string[],created_at}
```

### Sovereign
```
GET /api/sovereign/posture     -> {pillars:[{key,label,status,evidence}]}
GET /api/sovereign/residency   -> [{model,location,jurisdiction,egress:boolean}]
```

### Health
```
GET /api/health                -> {status,db,litellm,prometheus,version}
```

---

## D. Skema database (Drizzle, PostgreSQL 16)

```sql
users(id uuid pk, email citext unique, name text, password_hash text,
      role text check in ('admin','operator','developer','viewer'),
      team_id uuid null, is_active bool default true,
      created_at timestamptz default now(), last_login_at timestamptz)

teams(id uuid pk, name text unique, budget_usd numeric(10,2) null,
      created_at timestamptz default now())

refresh_tokens(id uuid pk, user_id uuid fk, token_hash text,
               expires_at timestamptz, revoked bool default false,
               created_at timestamptz default now())

models(id uuid pk, name text unique, upstream_model text,
       provider text, size_gb numeric, ctx int,
       residency text check in ('local','external'),
       status text default 'ok', created_at timestamptz default now())

nodes(id text pk, host text, role text, ip inet, residency text,
      last_seen timestamptz, meta jsonb)

deployments(id uuid pk, node_id text fk, model_id uuid fk,
            lan_ip inet, ctx int, port int, flags text,
            status text, step text, log jsonb default '[]',
            created_by uuid, created_at timestamptz default now(),
            finished_at timestamptz)

api_keys(id uuid pk, alias text, litellm_key_id text, key_suffix text,
         team_id uuid fk null, models text[], budget_usd numeric,
         rpm int, expires_at timestamptz, status text default 'active',
         created_at timestamptz default now())

audit_events(id bigserial pk, at timestamptz default now(), actor text,
             action text, object text, result text, ip inet, detail jsonb)

spend_rollup(id bigserial pk, bucket timestamptz, model text, key_alias text,
             requests int, tokens_in bigint, tokens_out bigint,
             spend_usd numeric(12,6), unique(bucket,model,key_alias))
```

Aturan: `audit_events` **append-only** — tidak ada `UPDATE`/`DELETE` dari aplikasi.

---

## E. Token desain (LXD UI / Canonical Vanilla)

```css
:root[data-theme="light"]{
  --bg:#fff; --bg-alt:#f7f7f7; --panel:#fff; --panel-alt:#fafafa;
  --border:#d9d9d9; --border-strong:#b6b6b6;
  --text:#111; --text-muted:#666; --text-dim:#8a8a8a;
  --accent:#0f62b8; --accent-hover:#0b4d92; --accent-soft:#e8f1fb;
  --ok:#0e8420; --ok-soft:#e7f5ea;
  --warn:#c77700; --warn-soft:#fdf3e2;
  --crit:#c7162b; --crit-soft:#fbe9eb;
  --sidebar:#1b1b1b; --sidebar-text:#e6e6e6; --sidebar-muted:#9a9a9a;
  --sidebar-active:#2b2b2b;
}
:root[data-theme="dark"]{
  --bg:#141414; --bg-alt:#1b1b1b; --panel:#1f1f1f; --panel-alt:#242424;
  --border:#333; --border-strong:#4a4a4a;
  --text:#f0f0f0; --text-muted:#a8a8a8; --text-dim:#7d7d7d;
  --accent:#4aa3ff; --accent-hover:#6db6ff; --accent-soft:#12304d;
  --ok:#4fd06a; --ok-soft:#12351c; --warn:#ffb04a; --warn-soft:#3a2a10;
  --crit:#ff6b7a; --crit-soft:#3d1418;
  --sidebar:#0d0d0d; --sidebar-text:#e6e6e6; --sidebar-muted:#8a8a8a;
  --sidebar-active:#242424;
}
```

Aturan visual:
- radius **2 px** (kecuali avatar bulat), border **1 px**
- font: `Ubuntu` (UI), `Ubuntu Mono` (angka, ID, label teknis)
- tabel padat: header uppercase 11 px, baris 36–40 px
- aksen tunggal; status selalu kata + titik, bukan warna saja
- logo AMD: SVG resmi, `fill: currentColor`, tinggi 15 px di sidebar

---

## F. Peta layar (web)

| Route | Layar |
|---|---|
| `/login` | form login + SSO |
| `/` | Main dashboard |
| `/tokens` | Token traffic |
| `/monitoring` | Monitoring per node |
| `/cluster` | Cluster |
| `/projects` | Projects + tenant |
| `/deploy` | Deploy model (3 langkah) |
| `/keys` | API keys |
| `/users` | Users & roles |
| `/audit` | Audit log |
| `/sovereign` | Sovereign posture |
