# OMNITRIX — web UI

Next.js 15 (App Router) + React 19 + TypeScript 5.6 (strict) + Tailwind CSS 4.
The LXD UI design language from `draft-sovereign-platform.html` is ported into CSS
custom properties; charts are hand-rolled SVG (no chart library).

This app is the **BFF** for the control API: every read and write happens on the
Next.js server against `API_BASE_URL`. The browser never learns the API host, the
JWT, or the LiteLLM master key.

---

## Run

```bash
cd platform/web
cp .env.example .env.local
# .env.local: API_BASE_URL=http://localhost:8080 (host-run API)
npm install
npm run dev          # http://localhost:3000
```

Production:

```bash
API_BASE_URL=http://api:8080 npm run build
API_BASE_URL=http://api:8080 npm start
```

`next.config.ts` sets `output: "standalone"`, so the deployable artifact is
`.next/standalone/` (copy `.next/static` and `public/` alongside it). A
multi-stage `Dockerfile` (node:22-alpine) is included for the compose stack.

`API_BASE_URL` is read at request time on the server. It is **not** a
`NEXT_PUBLIC_*` variable and must never be.

---

## Auth / cookie flow

1. `POST /api/auth/login` (Next route handler) receives `{email,password,remember}`.
2. It calls `POST {API_BASE_URL}/api/auth/login` server-to-server and receives
   `{token, refresh, user}`.
3. Only `user` is returned to the browser. The tokens are written as httpOnly
   cookies:
   - `omx_token` — access token, `SameSite=Strict`, `HttpOnly`, 8 h, `Secure`
     in production.
   - `omx_refresh` — refresh token, `HttpOnly`, 7 d (30 d when “Ingat perangkat
     ini” is checked).
4. `(app)/layout.tsx` calls `requireSession()` → `GET /api/auth/me` with the
   bearer token. No valid session → `redirect("/login")`.
5. `POST /api/auth/logout` revokes server-side (best effort) and clears both
   cookies; the topbar then navigates to `/login`.

`Secure` cookies require HTTPS in production. Traefik terminates TLS in the
stack plan; if you serve the UI over plain HTTP on the LAN, the cookies will not
be sent — terminate TLS first.

**Refresh is not wired yet.** The API exposes `POST /api/auth/refresh`, but this
UI never consumes it: after the 8 h access cookie expires the operator logs in
again. The refresh cookie is stored now so adding the flow later needs no login
change. Do not treat “remember 30 days” as a 30-day session today.

### BFF route handlers

| Route | Purpose |
|---|---|
| `POST /api/auth/login` | credential exchange + cookie issuance |
| `POST /api/auth/logout` | revoke + clear cookies |
| `POST /api/keys` | create virtual key (full value returned once) |
| `DELETE /api/keys/:id` | delete key |
| `POST /api/keys/:id/block` | block key |
| `GET /api/deploy/preflight` | proxy preflight check |
| `POST /api/deploy` | start deployment |
| `GET /api/deploy/:id` | poll deployment status/log |
| `GET /api/audit/export` | stream the JSONL audit export as a download |

All of them read the session cookie on the server; none accept a token from the
browser.

---

## Screens — wired vs presentation-only

| Route | State | Data source |
|---|---|---|
| `/login` | **wired** | `POST /api/auth/login` via BFF; SSO button disabled (`not configured`) |
| `/` | **wired** | `GET /api/fleet`; shell also reads `GET /api/health` |
| `/tokens` | **wired** | `summary`, `timeseries`, `by-model`, `by-key`, `requests` (range `1h/24h/7d`) |
| `/monitoring` | **wired (snapshot)** | `GET /api/fleet`; no history — see gaps |
| `/cluster` | **wired** | `GET /api/fleet`, including `instances[]` |
| `/projects` | **mixed** | tenant table = `GET /api/teams`; LXD project table is static |
| `/deploy` | **wired** | `GET /api/fleet`, `GET /api/models`, preflight, deploy, status polling |
| `/keys` | **wired** | `GET /api/keys`, `GET /api/models`, `GET /api/teams`; create/block/delete |
| `/users` | **mixed** | `GET /api/users` + `GET /api/teams`; invite button disabled; permission matrix static |
| `/audit` | **wired** | `GET /api/audit?limit=50`, `GET /api/audit/export` |
| `/sovereign` | **wired** | `GET /api/sovereign/posture`, `GET /api/sovereign/residency` |

Error handling: every screen renders a titled `Control API tidak tersedia` panel
with the upstream message and a hint when a call fails. Partial failures are
isolated per panel (e.g. token KPIs can fail while the request table renders).
Empty collections get a proper empty state, never a blank region.

### Known gaps (deliberately not faked)

- **Monitoring history** — the contract only exposes current values via
  `/api/fleet`. Node time-series need a Prometheus range query; the page says so
  instead of drawing synthetic sparklines.
- **Projects** — there is no `/api/projects` in CONTRACTS.md. The LXD project
  catalog is static and labelled as such; tenant data is real.
- **Users invite** — `POST /api/users` exists in the contract but is not wired;
  the button is disabled with an explanatory tooltip.
- **Organization / `org_admin`** — LiteLLM returns 403/400 without an Enterprise
  licence. The Projects screen states this rather than hiding it.
- **Deploy polling** — treats statuses matching `done|success|complete|failed|error|cancel`
  as terminal and polls every 2 s. If the API uses a different vocabulary,
  adjust `TERMINAL` in `src/components/deploy-wizard.tsx`.
- **Deploy payload** — sends `{node, model, lan_ip, ctx?, port?, flags?}` with the
  model **name** (not its row id), matching LiteLLM model keys.
- **Cached / reasoning tokens** — shown as `n/a` when upstream omits them;
  never estimated.

---

## Design system

`src/app/globals.css` is the single source of truth:

- `:root[data-theme="light"]` / `[data-theme="dark"]` hold the CONTRACTS §E
  tokens (`--bg`, `--panel`, `--border`, `--accent`, status colours, sidebar).
- `@theme inline` maps them to Tailwind utilities (`bg-panel`, `text-muted`,
  `border-border`, `font-mono`, 2 px radii).
- Component classes (`.kpi`, `.node`, `.pill`, `.panel`, `.steps`, `.log`, …)
  are ported from the approved mockup: 1 px borders, 2 px radius (avatars are
  the only circles), dense tables with 11 px uppercase headers.
- Ubuntu and Ubuntu Mono are loaded via `next/font/google` and exposed as
  `--font-ubuntu` / `--font-ubuntu-mono`.
- Theme is applied before first paint by a tiny inline script in the root
  layout; `ThemeToggle` flips `data-theme` and persists `omnitrix-theme`.

## Accessibility

- Skip link to `#main`; all navigation is real links with `aria-current="page"`.
- Global `:focus-visible` outline is 2 px `--accent`.
- Status is always **word + dot**, never colour alone (`Status` component).
- Tables have `<caption>` (screen-reader only) and `scope="col"` / `scope="row"`.
- Key modal traps Tab, closes on Escape, focuses the first field, restores focus
  to the opener and locks background scroll.
- Deploy log is `aria-live="polite"`; errors use `role="alert"`.
- Sidebar collapses to a 60 px icon rail at ≤860 px; labels stay in `title` /
  accessible names.

## Layout

```
src/
  app/
    layout.tsx            root: fonts, metadata, pre-paint theme script
    globals.css           tokens + LXD component layer + responsive rules
    login/                page + client form
    (app)/                guarded shell (sidebar + topbar)
      page.tsx            /            main dashboard
      tokens/             /tokens
      monitoring/         /monitoring
      cluster/            /cluster
      projects/           /projects
      deploy/             /deploy
      keys/               /keys
      users/              /users
      audit/              /audit
      sovereign/          /sovereign
    api/                  BFF route handlers (auth, keys, deploy, audit export)
  components/             sidebar, topbar, kpi, node-card, bar, pill, table bits,
                          charts, modal, theme toggle, AMD logo, deploy wizard,
                          key modal/actions, spend table
  lib/
    api.ts                typed server-only API client + contract types
    auth.ts               cookie/session helpers
    format.ts             id-ID / Asia/Jakarta formatting
```
