# `db/` — OMNITRIX platform database layer

Drizzle ORM schema, SQL migration and idempotent seed for `omnitrix_platform`
(PostgreSQL 16). `schema.ts` is the single source of truth: the control API
imports it directly, so a column that exists here exists everywhere.

```
db/
├── schema.ts                 # Drizzle table definitions + inferred types
├── migrations/
│   ├── 0000_init.sql         # hand-written DDL (extensions, tables, append-only trigger)
│   └── meta/                 # drizzle-kit journal + snapshot — do not edit
├── seed.ts                   # idempotent seed (argon2 admin, teams, models, nodes)
├── drizzle.config.ts
├── package.json
└── tsconfig.json
```

---

## 1. Prerequisites

- Node.js **20+** and npm
- The Postgres 16 container from `platform/docker-compose.yml`, published on
  host port **5433** (on purpose — it must not collide with a native 5432):

  ```
  postgres://omnitrix:omnitrix@127.0.0.1:5433/omnitrix_platform
  ```

  From inside the docker network the same database is `postgres:5432`. The
  `5433` port exists for debugging and for running migrations from the host.

---

## 2. Configuration

Both `drizzle.config.ts` and `seed.ts` load `.env` via `dotenv`.

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `DATABASE_URL` | no | `postgres://omnitrix:omnitrix@127.0.0.1:5433/omnitrix_platform` | Connection string |
| `SEED_ADMIN_PASSWORD` | no | `omnitrix2026` | Initial password for seeded users |

`DATABASE_URL` falls back to the local dev URL so `db:generate` works without a
database. For anything that touches a real database, set it explicitly.

---

## 3. Install

```bash
cd platform/db
npm install
```

---

## 4. Apply migrations

```bash
# via drizzle-kit (reads migrations/meta/_journal.json, applies pending files)
DATABASE_URL=postgres://omnitrix:omnitrix@127.0.0.1:5433/omnitrix_platform \
  npm run db:migrate
```

Or apply the SQL directly — it is plain, idempotent PostgreSQL:

```bash
psql postgres://omnitrix:omnitrix@127.0.0.1:5433/omnitrix_platform \
  -v ON_ERROR_STOP=1 -f migrations/0000_init.sql
```

What `0000_init.sql` does:

1. `CREATE EXTENSION IF NOT EXISTS citext` (case-insensitive email) and
   `pgcrypto` (`gen_random_uuid()`; core since PG 13, kept for older databases).
2. Creates the nine tables with inline foreign keys, check constraints and
   indexes. Every statement is `IF NOT EXISTS`, so a second run is a no-op.
3. Installs the **append-only guard** on `audit_events`:
   `BEFORE UPDATE OR DELETE` (row-level) and `BEFORE TRUNCATE` (statement-level)
   triggers that `RAISE EXCEPTION ... ERRCODE 42501`, plus a `REVOKE` for
   non-owner roles.

The file uses `--> statement-breakpoint` separators so drizzle-kit executes each
statement on its own; drizzle-kit wraps the whole file in one transaction.

### Changing the schema later

```bash
# 1. edit schema.ts
npm run db:generate      # writes migrations/0001_*.sql + a new snapshot
# 2. read the generated SQL — never apply it blind
npm run db:migrate
```

> **Extensions are not generated.** `drizzle-kit generate` never emits
> `CREATE EXTENSION`, so the generated `0000_*.sql` cannot create `citext` on a
> clean database. That is why `0000_init.sql` is hand-written and starts with
> the two `CREATE EXTENSION IF NOT EXISTS` statements. Any future migration that
> relies on an extension must add that line itself.

`npm run db:push` exists for throwaway local databases only: it diffs straight
to the database and leaves no migration behind. Do not use it on the VM.

---

## 5. Seed

```bash
DATABASE_URL=postgres://omnitrix:omnitrix@127.0.0.1:5433/omnitrix_platform \
  npm run seed
```

Output:

```
OMNITRIX seed → postgres://omnitrix:***@127.0.0.1:5433/omnitrix_platform
  teams   2
  models  4
  nodes   4
  users   3
  audit   5 event(s) appended
  admin   admin@omnitrix.local
Seed complete. Re-running is safe; an existing password is never overwritten.
```

### What it creates

| Table | Rows |
|---|---|
| `users` | `admin@omnitrix.local` (admin), `ops@omnitrix.local` (viewer), `dev@omnitrix.local` (developer, team `research`) |
| `teams` | `platform` (budget 200.00), `research` (budget 80.00) |
| `models` | `qwen4-35b-a3b` (local, 46 GB, ctx 65536), `gpt-oss-20b` (local, 23 GB, ctx 32768), `qwen3.8-27b` (local, 44 GB, ctx 32768), `deepseek/deepseek-v4.1-flash` (external, ctx 1048576) |
| `nodes` | `node1` control `192.168.1.10`; `node2` worker `.11`; `node3` worker `.13`; `node4` worker `.12` |
| `audit_events` | five `seed.*` rows describing the run |

All three users get the **same** argon2id hash of `SEED_ADMIN_PASSWORD`
(default `omnitrix2026`). The script logs the admin email, never the password,
and prints a warning when the default password is in use.

### Idempotency rules

- Teams, models and nodes are **upserted** on their natural key, so re-running
  converges them to the values above.
- Users are upserted on `email`; `name`, `role` and `team_id` are refreshed.
- **`password_hash` and `is_active` are never overwritten.** Re-seeding will not
  reset a password that has been changed, and will not silently re-enable an
  account an administrator disabled.
- `audit_events` is append-only, so each run appends a fresh `seed.run` block.
  Repeated runs therefore grow the audit log — that is intended.

> **Warning.** Re-running the seed is safe, but it **will not overwrite an
> existing admin password**. If `admin@omnitrix.local` already exists, changing
> `SEED_ADMIN_PASSWORD` has no effect on it. Reset a password deliberately (the
> API's change-password route, or a targeted `UPDATE users SET password_hash=…`
> with a freshly hashed value). Likewise, deleting the row and re-seeding is the
> only way to get the seed's default password back.

---

## 6. Verify

```bash
export PGURL=postgres://omnitrix:omnitrix@127.0.0.1:5433/omnitrix_platform

# tables
psql "$PGURL" -c '\dt'

# row counts after seeding
psql "$PGURL" -c 'select
  (select count(*) from users)  as users,
  (select count(*) from teams)  as teams,
  (select count(*) from models) as models,
  (select count(*) from nodes)  as nodes,
  (select count(*) from audit_events) as audit;'

# the catalog as the API will see it
psql "$PGURL" -c 'select name, provider, size_gb, ctx, residency from models order by name;'
psql "$PGURL" -c 'select id, role, host(ip) as ip, residency from nodes order by id;'

# citext is really case-insensitive
psql "$PGURL" -c "select email from users where email = 'ADMIN@OMNITRIX.LOCAL';"

# append-only must fail with 42501 (run each; both are expected to error)
psql "$PGURL" -c "update audit_events set actor='tamper' where id=1;"
psql "$PGURL" -c 'delete from audit_events where id=1;'
psql "$PGURL" -c 'truncate audit_events;'
```

The last three commands **must** return
`ERROR: audit_events is append-only: UPDATE/DELETE/TRUNCATE is rejected`.
If they succeed, the trigger is missing — re-apply `0000_init.sql`.

Check the guard and the schema state from the catalog:

```bash
psql "$PGURL" -c "select tgname from pg_trigger
                  where tgrelid='audit_events'::regclass and not tgisinternal;"
psql "$PGURL" -c "select conname, contype from pg_constraint
                  where conrelid='users'::regclass;"
```

---

## 7. Schema notes for the API implementers

- **`numeric` is a string in TypeScript.** `budget_usd`, `size_gb` and
  `spend_usd` come back as `"46.00"`, not `46`. Keep money in `numeric`
  end-to-end; never parse it into a float to do arithmetic.
- **`users.email` is `citext`** — `Admin@x` and `admin@x` collide on purpose,
  and `where email = $1` is already case-insensitive. No `lower()` needed.
- **`inet` columns** (`nodes.ip`, `deployments.lan_ip`, `audit_events.ip`) accept
  a string like `'192.168.1.10'`. Use `host(ip)` in SQL to compare/display; in
  PostgreSQL 18+ `inet::text` renders a host address with `/32`.
- **`audit_events` has no foreign keys** and must stay that way: an audit row has
  to outlive the object it describes. Write rows; never update or delete.
  Export is a read (`select ... order by at` → JSONL), not a purge.
- **`deployments.log`** is a JSONB array of progress lines; the API appends.
- **`api_keys` stores metadata only** — the secret lives in LiteLLM. `models`
  is the `text[]` allow-list.

### Defaults that go beyond CONTRACTS.md § D

The contract does not specify defaults for these; they were chosen to make the
API's inserts unambiguous and are the only deviations from the literal pseudo-SQL:

| Column | Default | Why |
|---|---|---|
| `deployments.status` | `'pending'` | created before the first orchestrator step |
| `deployments.log` | `'[]'::jsonb` | matches the contract |
| `api_keys.models` | `'{}'::text[]` | key created with no allow-list yet |
| `api_keys.status` | `'active'` | matches the contract |
| `spend_rollup.requests/tokens_in/tokens_out/spend_usd` | `0` | lets the collector upsert with partial columns |

`deployments.step` is nullable (no default) and `users.role` has **no** default —
the API must supply it, so a missing role fails loudly instead of silently
creating a `viewer`.

---

## 8. Reset (development only)

```bash
psql "$PGURL" -c 'drop schema public cascade; create schema public;'
npm run db:migrate && npm run seed
```

This destroys everything, including audit history — the append-only trigger
protects rows, not the schema. Never run it against the deployed VM database
unless you mean it.

---

## 9. Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `ECONNREFUSED 127.0.0.1:5433` | Container not up, or port not published. `docker compose ps postgres`. |
| `password authentication failed` | Wrong user/password in `DATABASE_URL`. The container's credentials are in `docker-compose.yml`. |
| `type "citext" does not exist` | The `citext` extension was not created — you are not running the migration file, or the role lacks `CREATE EXTENSION`. Apply `0000_init.sql` as the database owner. |
| `relation "users" does not exist` from the seed | Migrations were not applied. `npm run db:migrate` first. |
| `permission denied for table audit_events` | The app role is not the table owner and the migration's `REVOKE` applies. Grant `INSERT, SELECT` to the app role; `UPDATE`/`DELETE` stay revoked by design. |
| `drizzle-kit: command not found` | `npm install` has not run in this directory. |

---

## 10. Not covered here

- Migrations are applied by this package only. There is no runtime auto-migrate
  in the API — the deploy pipeline runs `npm run db:migrate` as a separate step.
- No backup/restore tooling: `pg_dump` on the VM is out of scope for this
  directory.
- The seed creates **no** API keys, deployments or spend rows: those are produced
  by the API and the LiteLLM collector, not by fixtures.
