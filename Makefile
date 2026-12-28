# =============================================================================
# OMNITRIX platform — operator shortcuts.
# Run from this directory (`platform/`). Docker + compose v2 required.
# =============================================================================
COMPOSE := docker compose

.DEFAULT_GOAL := up
.PHONY: deploy up down logs build migrate seed psql health reset-db

# One-shot deploy of everything (LXD API, workers, control VM, LiteLLM, verify).
# Edit scripts/deploy.env first. Needs ssh access to the nodes.
deploy:
	./scripts/omnitrix-deploy.sh all

# Start (or reconcile) the whole stack in the background.
up:
	$(COMPOSE) up -d --build

# Stop and remove containers + the bridge network. Keeps pgdata and audit.
down:
	$(COMPOSE) down

# Follow logs from every service, last 100 lines each. Ctrl-C to detach.
logs:
	$(COMPOSE) logs -f --tail=100

# Rebuild images without starting anything. Use after dependency changes.
build:
	$(COMPOSE) build --pull

# Migrations live in ./db (@omnitrix/db + drizzle-kit), not in the api image, so
# the db package is bind-mounted into a one-off api container (node:22 + pg are
# already there) and its own deps are installed on the fly. --no-deps only skips
# starting postgres; the container still joins the omnitrix network so the
# DATABASE_URL host `postgres` resolves.
migrate:
	$(COMPOSE) run --rm --no-deps -v "$(CURDIR)/db:/db" -w /db --entrypoint sh api -c 'npm install --no-audit --no-fund --silent && npm run db:migrate'

# Seed is idempotent by design (db/seed.ts) — safe to re-run.
seed:
	$(COMPOSE) run --rm --no-deps -v "$(CURDIR)/db:/db" -w /db --entrypoint sh api -c 'npm install --no-audit --no-fund --silent && npm run seed'

# Interactive psql as the `omnitrix` role on omnitrix_platform.
psql:
	$(COMPOSE) exec postgres psql -U omnitrix -d omnitrix_platform

# End-to-end health through Traefik (not the container): proves routing works.
health:
	curl -fsS http://127.0.0.1:8081/api/health

# DESTRUCTIVE: drops the pgdata AND audit volumes, then restarts an empty DB.
reset-db:
	$(COMPOSE) down -v && $(COMPOSE) up -d postgres
