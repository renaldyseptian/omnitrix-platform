# syntax=docker/dockerfile:1
# =============================================================================
# OMNITRIX web (Next.js 15, App Router) — multi-stage, standalone output.
# Build context: ./web
#
# REQUIRES `output: 'standalone'` in web/next.config.ts. Without it
# .next/standalone does not exist and this build fails at the copy step — that
# failure is intentional, it is louder than shipping a 900 MB image.
# =============================================================================

# --- Stage 1: dependencies ---------------------------------------------------
FROM node:22-alpine AS deps
WORKDIR /app

COPY package.json package-lock.json* ./
RUN if [ -f package-lock.json ]; then npm ci; else npm install; fi

# --- Stage 2: build ----------------------------------------------------------
FROM node:22-alpine AS build
WORKDIR /app

# Next.js build peaks at 2-3 GB on this app (React 19 + Tailwind 4 + type
# checking). 3072 MB keeps it inside the VM's budget; run builds while
# Grafana/Prometheus are idle (see STACK-PLAN §4).
ENV NODE_OPTIONS=--max-old-space-size=3072
ENV NEXT_TELEMETRY_DISABLED=1

COPY --from=deps /app/node_modules ./node_modules
COPY . .
# `public/` is not guaranteed to exist in a fresh repo; create it so the
# runtime COPY below never fails on an empty assets directory.
RUN mkdir -p public && npm run build

# --- Stage 3: runtime --------------------------------------------------------
FROM node:22-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    PORT=3000 \
    HOSTNAME=0.0.0.0 \
    NEXT_TELEMETRY_DISABLED=1

# Dedicated unprivileged user. 1001 avoids colliding with the image's built-in
# `node` (1000) so file ownership stays unambiguous across stages.
RUN addgroup -g 1001 -S nodejs \
    && adduser -S nextjs -u 1001

# standalone/ carries server.js plus the minimal node_modules Next traced.
COPY --from=build --chown=nextjs:nodejs /app/.next/standalone ./
# static/ and public/ are NOT included in standalone — copy them by hand.
COPY --from=build --chown=nextjs:nodejs /app/.next/static ./.next/static
COPY --from=build --chown=nextjs:nodejs /app/public ./public

# Image optimisation and ISR write here at runtime; create it owned by nextjs
# so next/image does not fail with EACCES.
RUN mkdir -p /app/.next/cache && chown -R nextjs:nodejs /app/.next

USER nextjs

EXPOSE 3000

CMD ["node", "server.js"]
