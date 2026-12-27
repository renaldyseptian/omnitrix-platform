# syntax=docker/dockerfile:1
# =============================================================================
# OMNITRIX control API (Fastify 5 + TypeScript) — multi-stage build.
#
# Build context: the PLATFORM ROOT (docker-compose.yml: build.context = "."),
# not ./api. Reason: src/db.ts imports ../../db/schema.ts, and esbuild must be
# able to resolve that path at build time. The runtime image never needs the
# schema (esbuild bundles everything except the deps listed as --external), so
# only `dist/` is copied into the final stage.
#
# Produces a runtime image with ONLY dist/ + production node_modules.
# No compiler, no devDependencies, no root process.
# =============================================================================

# --- Stage 1: dependencies (all of them; the build needs tsc) ----------------
FROM node:22-alpine AS deps
WORKDIR /app

# argon2 (password hashing) is a native module. It usually resolves a prebuilt
# musl binary, but if the prebuild for this node ABI is missing npm falls back
# to node-gyp — which needs a toolchain on alpine. Installing it here (and in
# prod-deps) keeps the build reproducible instead of failing on a cold registry.
RUN apk add --no-cache python3 make g++

# package-lock.json is optional so the image still builds before the API team
# commits a lockfile. With a lockfile present, `npm ci` gives reproducible builds.
COPY api/package.json api/package-lock.json* ./
RUN if [ -f package-lock.json ]; then npm ci; else npm install; fi

# --- Stage 2: build ----------------------------------------------------------
FROM node:22-alpine AS build
WORKDIR /app

# The VM has 12 GiB shared with Grafana/Prometheus, so cap the heap explicitly
# rather than letting V8 infer it from host RAM and get OOM-killed.
ENV NODE_OPTIONS=--max-old-space-size=2048
ENV NODE_ENV=development

COPY --from=deps /app/node_modules ./node_modules
COPY api/ ./
# The schema lives one level up from api/, so esbuild resolves ../../db/schema.ts.
COPY db/schema.ts /db/schema.ts
# Fail loudly here rather than at runtime.
RUN npm run build

# --- Stage 3: production dependencies only ----------------------------------
FROM node:22-alpine AS prod-deps
WORKDIR /app
RUN apk add --no-cache python3 make g++
COPY api/package.json api/package-lock.json* ./
RUN if [ -f package-lock.json ]; then npm ci --omit=dev; else npm install --omit=dev; fi \
    && npm cache clean --force

# --- Stage 4: runtime --------------------------------------------------------
FROM node:22-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    PORT=8080 \
    AUDIT_DIR=/var/lib/omnitrix/audit

# node4's LXD REST API answers but stays auth=untrusted, so the dashboard drives
# it with `ssh amd@192.168.1.12 lxc ...`. The alpine base ships no ssh binary and
# its absence showed up as "lxd ssh: spawn ssh ENOENT" in /api/fleet.
RUN apk add --no-cache openssh-client

# Audit directory must exist and be writable by the non-root user BEFORE the
# named volume `audit` is mounted over it — Docker copies this ownership into a
# fresh volume, so the append-only writes succeed without running as root.
RUN mkdir -p /var/lib/omnitrix/audit \
    && chown -R node:node /var/lib/omnitrix

COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=build     --chown=node:node /app/dist          ./dist
COPY --chown=node:node api/package.json ./

# node:22-alpine ships uid/gid 1000 `node`. Never run the control API as root:
# it holds LXD client certs and the LiteLLM master key.
USER node

EXPOSE 8080

# Fastify's SIGTERM handling closes the listener and drains in-flight requests;
# exec form keeps node as PID 1 so that signal actually arrives.
CMD ["node", "dist/server.js"]
