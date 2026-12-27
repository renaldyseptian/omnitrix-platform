import 'dotenv/config';
import { defineConfig } from 'drizzle-kit';

/**
 * Drizzle Kit configuration.
 *
 * Local development talks to the Postgres 16 container through the host port
 * published on purpose (5433, so it never collides with a native 5432).
 * Inside the docker network the same database answers on `postgres:5432`.
 *
 *   DATABASE_URL=postgres://omnitrix:omnitrix@127.0.0.1:5433/omnitrix_platform
 */
const DEFAULT_DATABASE_URL = 'postgres://omnitrix:omnitrix@127.0.0.1:5433/omnitrix_platform';

const url = process.env.DATABASE_URL;

if (!url) {
  // Not fatal: keeps `npm run db:generate` usable on a laptop with no database.
  console.warn(
    `[drizzle] DATABASE_URL is not set — assuming local dev default (${DEFAULT_DATABASE_URL}).`,
  );
}

export default defineConfig({
  dialect: 'postgresql',
  schema: './schema.ts',
  out: './migrations',
  dbCredentials: {
    url: url ?? DEFAULT_DATABASE_URL,
  },
  strict: true,
  verbose: true,
});
