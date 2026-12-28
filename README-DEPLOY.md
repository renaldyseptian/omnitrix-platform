# OMNITRIX — Deployment Runbook

Target host: **`omnitrix-dashboard` / 192.168.1.25** — Ubuntu 24.04, LXD **VM**, 6 vCPU,
12 GiB RAM, 96 GB disk.
Scope: Traefik + Postgres + control API + web, as four containers on one bridge network.

> This VM is a *virtual machine*, not an LXC container, so Docker needs no
> `security.nesting=true` / `security.privileged=true` tuning. If the deployment
> ever moves to an LXC container, set `security.nesting=true` first.

---

## 0. One-shot deploy (semua dalam satu perintah)

```bash
cp scripts/deploy.env scripts/deploy.env.local   # isi IP & password node
./scripts/omnitrix-deploy.sh all
# atau: make deploy
```

Skrip menjalankan lima tahap berurutan, dan tiap tahap **cek dulu sebelum buat** (aman diulang):

| Tahap | Yang dilakukan |
|---|---|
| `lxd_api` | set `core.https_address :8443`, buat & percayakan client cert di keempat node, restart daemon |
| `workers` | node2/3/4: network `mvl0` (macvlan), container `llm-node*`, IP statis, build llama.cpp **Vulkan**, salin model ke `/opt/models`, unit systemd 256k/4 slot, start, tunggu `/health` |
| `control` | project `Omnitrix`, VM `omnitrix-dashboard` (6 vCPU/8 GiB/100 GiB, `192.168.1.25`), Docker official, clone repo, tulis `.env` (secret di-generate), `compose build/up`, `migrate`, `seed` |
| `litellm` | VM `litellm-vm` (`192.168.1.20`), Postgres, venv litellm + prisma, `/etc/litellm/config.yaml` (pool `qwen4` → .22/.23/.24), unit systemd, tunggu readiness |
| `verify` | `/health` tiap worker, LiteLLM readiness, dashboard `/api/health`, daftar model, uji generate `qwen4` |

Pilih tahap tertentu saja:

```bash
./scripts/omnitrix-deploy.sh workers     # hanya node2/3/4
./scripts/omnitrix-deploy.sh control     # hanya dashboard + docker stack
./scripts/omnitrix-deploy.sh litellm     # hanya LiteLLM
./scripts/omnitrix-deploy.sh verify      # hanya pengecekan
```

Nilai yang diatur ada di **`scripts/deploy.env`** (IP node, `SSH_USER`/`SSH_PASS`/`SSH_KEY`,
parent macvlan per node, nama file model, `CTX`/`PARALLEL`, `LITELLM_MASTER_KEY`,
`REPO_URL`, ukuran VM). Salin ke `deploy.env.local` lalu sesuaikan — `deploy.env` dipakai
sebagai nilai bawaan.

Prasyarat di tiap node: Ubuntu 24.04, akses SSH dengan sudo, dan **model GGUF sudah tersedia**
(share NFS di `/mnt/models` atau salin manual ke `/opt/models/qwen4-35b-a3b` di container).

---

## 1. What runs where

| Host port | Bound by | Purpose |
|---|---|---|
| **8081** | Traefik → container `:80` | UI and `/api` — **the entry point** |
| **8443** | Traefik → container `:8443` | reserved for TLS (nothing routes here yet) |
| **127.0.0.1:5433** | Postgres → container `:5432` | DB, loopback only |
| 80 | nginx (native, untouched) | legacy dashboard |
| 3000 | Grafana (native, untouched) | monitoring |
| 9090 | Prometheus (native, untouched) | metrics |
| 8000 | legacy FastAPI (native, untouched) | old API |
| 5432 | host Postgres (native, untouched) | legacy `omnitrix` DB |

**Postgres is published on 5433, not 5432, on purpose.** The host already runs its
own PostgreSQL on 5432 for the legacy `omnitrix` database. Binding 5432 would make
the container fail with `address already in use`. Inside the Docker network the
service is still plain `postgres:5432`, which is what `DATABASE_URL` uses — the
5433 mapping exists only so an operator can `psql` from the host.

**Traefik is published on 8081, not 80, for the same class of reason**: nginx owns
host port 80. Coming up on 8081 lets the new stack run *beside* the old one, be
tested from a browser, and be cut over deliberately instead of at install time.
See §6 for switching to port 80.

---

## 2. Install Docker (official repo — **not** the snap)

The snap package ships a confined daemon that often cannot read `/var/run/docker.sock`
the way Traefik's provider expects, and its compose plugin lags. Use Docker's APT repo.

```bash
# 1. prerequisites
sudo apt-get update
sudo apt-get install -y ca-certificates curl gnupg

# 2. Docker's signing key
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg \
  -o /etc/apt/keyrings/docker.asc
sudo chmod a+r /etc/apt/keyrings/docker.asc

# 3. repository (VERSION_CODENAME = noble on 24.04)
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] \
https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" \
  | sudo tee /etc/apt/sources.list.d/docker.list > /dev/null

# 4. install engine + compose v2 plugin
sudo apt-get update
sudo apt-get install -y docker-ce docker-ce-cli containerd.io \
  docker-buildx-plugin docker-compose-plugin

# 5. enable + let your user talk to the daemon without sudo
sudo systemctl enable --now docker
sudo usermod -aG docker "$USER"     # log out / back in for this to apply

# 6. verify
docker run --rm hello-world
docker compose version             # expect v2.x
```

If `docker.io` or the `docker` snap is already installed, remove it first —
two daemons on one socket is a confusing failure mode:

```bash
sudo snap remove docker 2>/dev/null; sudo apt-get remove -y docker.io docker-compose
```

---

## 3. Prepare the host

```bash
cd ~/omnitrix/platform            # this directory

# environment
cp .env.example .env
chmod 600 .env
# edit: POSTGRES_PASSWORD, DATABASE_URL (same password), JWT_SECRET, NEXTAUTH_SECRET
#   JWT_SECRET / NEXTAUTH_SECRET:  openssl rand -base64 48   (>= 32 bytes, and identical)
#   POSTGRES_PASSWORD:            openssl rand -base64 24

# LXD client credentials for the api container (mounted read-only at /etc/omnitrix)
mkdir -p secrets/lxd && chmod 700 secrets/lxd
# drop lxd-client.crt and lxd-client.key here (paths are in .env)

# sanity: the substitution compose will use
docker compose config --quiet && echo "compose file OK"
```

`POSTGRES_PASSWORD` exists in `.env` even though `CONTRACTS.md §B` only lists
`DATABASE_URL`: the `postgres:16-alpine` entrypoint cannot parse a URL, it needs the
password as an env var. Keep the two values identical — the role is created once,
when the `pgdata` volume is first initialised.

Also make sure the build contexts exist — `api/` and `web/` must contain at least
`package.json` and `Dockerfile`. Recommended `.dockerignore` in each:

```
node_modules
.next
dist
.git
*.log
.env*
```

---

## 4. Build and start

```bash
make build      # docker compose build --pull   (first build: 5-10 min, Next.js is the slow part)
make up         # docker compose up -d --build
docker compose ps
```

Boot order is enforced by healthchecks, not sleeps: `postgres` must be **healthy**
before `api` starts; `web` starts with `api` (deliberately not health-gated — see
the comment in `docker-compose.yml`; `/api/health` depends on LiteLLM, and a control
node outage must not make the stack unstartable).

Resource ceilings from `docker-compose.yml`: api `512m`, web `768m`. With Grafana
(~330 MB) and Prometheus (~130 MB) already resident, the stack still sits comfortably
inside 12 GiB. Next.js build peaks at 2–3 GB — build while monitoring is idle.

---

## 5. Database, health, and verification

```bash
# schema (Drizzle) — the db/ package is mounted into a one-off api container
make migrate
make seed

# from inside the network
docker compose exec api wget -qO- http://127.0.0.1:8080/api/health

# through Traefik — this is the one that proves routing + headers + rate-limit
make health
curl -fsS http://127.0.0.1:8081/api/health | jq .

# the UI
curl -I http://127.0.0.1:8081/          # expect 200 and security headers
```

`/api/health` returns `{status, db, litellm, prometheus, version}` per
`CONTRACTS.md §C`. Expect:

```json
{"status":"ok","db":"ok","litellm":"ok","prometheus":"ok","version":"…"}
```

`db: "fail"` → check `docker compose logs postgres` and that the password in
`DATABASE_URL` matches `POSTGRES_PASSWORD`. `litellm`/`prometheus` failing while
`db` is ok means the control node or host service is unreachable from inside the
bridge — the stack still serves, with stale data. That is intended.

From another machine on the LAN: <http://192.168.1.25:8081/>.

Healthcheck states:

```bash
docker compose ps --format 'table {{.Service}}\t{{.Status}}'
# traefik   Up (healthy)
# postgres  Up (healthy)
# api       Up (healthy)
# web       Up (healthy)
```

A failing healthcheck does **not** auto-restart a container (`restart: unless-stopped`
only reacts to exits). Inspect logs instead:

```bash
make logs
docker compose logs -f api
docker compose logs -f traefik | grep -i 'error\|router'
```

---

## 6. If you want port 80 (cutover from nginx)

Only do this when the legacy dashboard is ready to retire. **Stopping nginx takes the
old UI and the legacy `/api` proxy offline.**

```bash
# 1. see what nginx is actually serving before you kill it
ls /etc/nginx/sites-enabled/
sudo grep -r "proxy_pass\|listen" /etc/nginx/sites-enabled/

# 2. stop it (reversible)
sudo systemctl stop nginx
#    and only once you are sure:  sudo systemctl disable nginx

# 3. confirm 80 is free
sudo ss -ltnp '( sport = :80 )'

# 4. point Traefik at 80 — in docker-compose.yml, traefik.ports:
#       - "8081:80"   ->   - "80:80"
#    and in .env:
#       CORS_ORIGIN=http://192.168.1.25

# 5. re-create just Traefik
docker compose up -d traefik
curl -fsS http://127.0.0.1/api/health
```

Grafana (3000), Prometheus (9090), the host Postgres (5432) and the legacy FastAPI
(8000) are **not** affected by this and must keep running — do not stop them.
Traefik never binds 3000 or 9090.

---

## 7. Day-2 operations

```bash
make up        # reconcile / start
make down      # stop + remove containers and network (pgdata and audit survive)
make logs      # follow all logs
make psql      # psql as omnitrix on omnitrix_platform
make health    # curl through Traefik
```

Backup / restore:

```bash
docker compose exec -T postgres pg_dump -U omnitrix -d omnitrix_platform \
  | gzip > omnitrix_platform-$(date +%F).sql.gz

gunzip -c omnitrix_platform-2026-01-01.sql.gz \
  | docker compose exec -T postgres psql -U omnitrix -d omnitrix_platform
```

Updating the app:

```bash
git pull && make build && make up
```

Migrations run separately (`make migrate`) so a bad schema change never blocks a
container restart.

---

## 8. Teardown

```bash
make down                                  # keep data
make reset-db                              # DESTRUCTIVE: drops pgdata + audit volumes
docker compose down -v --rmi local         # full removal, including locally built images
```

`reset-db` deletes the `audit` volume too — export it first if the audit trail
matters (`docker compose exec api tar -cf - -C /var/lib/omnitrix audit > audit.tar`).

---

## 9. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `Bind for 0.0.0.0:8081 failed: port is already allocated` | something owns 8081 | `sudo ss -ltnp '( sport = :8081 )'`, pick another host port, update `CORS_ORIGIN` |
| `Bind for 5432 failed` | compose file was edited to publish 5432 | revert to `127.0.0.1:5433:5432` — the host DB owns 5432 |
| postgres restarts in a loop | password in `DATABASE_URL` ≠ `POSTGRES_PASSWORD` | set both to the same value, then `make reset-db` (the role is created only on first init) |
| `web` returns 500 on first request | started before `api` finished connecting | wait ~15 s; `docker compose restart web` if it persists |
| 404 on every path | router labels not loaded | `docker compose exec traefik traefik healthcheck`; check `traefik.enable=true` and that `--providers.docker.network=omnitrix` matches the service network |
| 502 from Traefik, containers healthy | wrong internal port label | api must advertise `8080`, web `3000` (`loadbalancer.server.port`) |
| `web` build fails at `.next/standalone` | `output: 'standalone'` missing | set it in `web/next.config.ts` (owner: web agent) |
| build OOM-killed | Next.js heap on a 12 GiB VM under load | re-run while Grafana/Prometheus are idle; `NODE_OPTIONS` is already capped at 3072 |
| `permissions denied` writing audit | volume created before the image's `chown` | `make reset-db` recreates the audit volume with correct ownership |

Traefik's dashboard is enabled but deliberately unrouted and unpublished. To look at
it: `ssh -L 8080:127.0.0.1:8080 192.168.1.25` then
`docker compose port traefik 8080` — or skip it, `traefik healthcheck` plus access
logs cover most routing problems.

---

## 10. What this layer assumes (owned elsewhere)

- `api/` exposes `npm run build` → `dist/server.js` and `GET /api/health`, and listens
  on `8080` inside the network with no host port. It does **not** own migrations —
  those live in `db/` and are run by `make migrate` / `make seed`.
- `db/` owns `db:migrate` (drizzle-kit) and `seed` (tsx). Both are bind-mounted into a
  throwaway api container, so `db/node_modules` appears on the host after the first
  run — add it to `.gitignore` rather than committing it.
- `web/` sets `output: 'standalone'` in `next.config.ts` and serves on `3000`.
- `api` reads `DATABASE_URL`, `JWT_SECRET`, `LITELLM_*`, `PROMETHEUS_URL`, `LXD_*`,
  `AUDIT_DIR`, `CORS_ORIGIN`; `web` reads `API_BASE_URL` and `NEXTAUTH_SECRET`
  (all per `CONTRACTS.md §B`).
- TLS/ACME is not enabled: LAN HTTP only. The switch-on recipe is commented at the
  bottom of `traefik/dynamic.yml`.
