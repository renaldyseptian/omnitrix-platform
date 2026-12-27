/**
 * Centralised, fail-fast configuration.
 *
 * Every variable in CONTRACTS.md §B is read here. Validation happens once, at
 * boot, and produces a single readable error listing *all* problems instead of
 * failing on the first one.
 */

import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
// src/config.ts -> ../package.json (the API package's own manifest)
const pkg = require('../package.json') as { version?: string };

export type LxdTransport = 'tls' | 'ssh';

export interface LxdSshTarget {
  /** SSH host or IP. */
  readonly host: string;
  /** SSH user. */
  readonly user: string;
}

export interface LxdNodeConfig {
  readonly id: string;
  readonly url: string;
  /** 'tls' = mTLS against the LXD REST API, 'ssh' = `lxc` over ssh (untrusted nodes). */
  readonly transport: LxdTransport;
  readonly ssh?: LxdSshTarget;
}

export interface AppConfig {
  readonly env: 'development' | 'production' | 'test';
  readonly host: string;
  readonly port: number;
  readonly logLevel: string;
  readonly version: string;

  readonly databaseUrl: string;
  readonly dbPoolMax: number;

  readonly jwtSecret: string;
  /** Access-token lifetime, seconds (JWT_TTL, default 900 = 15 min). */
  readonly accessTtlSec: number;
  /** Refresh-token lifetime, seconds (REFRESH_TTL, default 604800 = 7 days). */
  readonly refreshTtlSec: number;
  readonly cookieSecure: boolean;
  readonly cookieName: string;

  readonly litellm: {
    readonly url: string;
    readonly masterKey: string;
    readonly timeoutMs: number;
    /** How many /spend/logs rows we pull per refresh (aggregated in-process). */
    readonly spendLogLimit: number;
  };

  readonly prometheus: {
    readonly url: string;
    readonly timeoutMs: number;
  };

  readonly lxd: {
    readonly certPath: string;
    readonly keyPath: string;
    readonly timeoutMs: number;
    readonly nodes: readonly LxdNodeConfig[];
    readonly image: string;
  };

  readonly auditDir: string;
  readonly corsOrigins: readonly string[];
  readonly jurisdiction: string;
}

/**
 * Default fleet transports, per CONTRACTS.md §A.
 *
 * node4's LXD API answers `auth=untrusted` with the client certificate we hold,
 * so it is driven over ssh instead. Override the whole list with LXD_NODES
 * (JSON) if the topology changes.
 */
const DEFAULT_LXD_NODES: readonly LxdNodeConfig[] = [
  { id: 'node1', url: 'https://10.15.47.1:8443', transport: 'tls' },
  { id: 'node2', url: 'https://192.168.1.11:8443', transport: 'tls' },
  { id: 'node3', url: 'https://192.168.1.13:8443', transport: 'tls' },
  {
    id: 'node4',
    url: 'http://192.168.1.12:8443',
    transport: 'ssh',
    ssh: { host: '192.168.1.12', user: 'amd' },
  },
];

const MIN_JWT_SECRET_CHARS = 32;

type Env = Record<string, string | undefined>;

class Problems {
  private readonly list: string[] = [];

  add(message: string): void {
    this.list.push(message);
  }

  get count(): number {
    return this.list.length;
  }

  throwIfAny(): void {
    if (this.list.length === 0) return;
    const lines = this.list.map((p) => `  - ${p}`).join('\n');
    throw new Error(
      `Invalid configuration — the API cannot start.\n${lines}\n\nSee platform/api/README.md ("Environment") for the full contract.`,
    );
  }
}

function readString(env: Env, key: string, problems: Problems, fallback?: string): string {
  const raw = env[key];
  if (raw === undefined || raw.trim() === '') {
    if (fallback !== undefined) return fallback;
    problems.add(`${key} is required but not set`);
    return '';
  }
  return raw.trim();
}

function readInt(
  env: Env,
  key: string,
  problems: Problems,
  fallback: number,
  opts: { min?: number; max?: number } = {},
): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw.trim());
  if (!Number.isInteger(parsed)) {
    problems.add(`${key} must be an integer (got "${raw}")`);
    return fallback;
  }
  if (opts.min !== undefined && parsed < opts.min) {
    problems.add(`${key} must be >= ${opts.min} (got ${parsed})`);
    return fallback;
  }
  if (opts.max !== undefined && parsed > opts.max) {
    problems.add(`${key} must be <= ${opts.max} (got ${parsed})`);
    return fallback;
  }
  return parsed;
}

function readBool(env: Env, key: string, fallback: boolean): boolean {
  const raw = env[key];
  if (raw === undefined || raw.trim() === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(raw.trim().toLowerCase());
}

function parseLxdNodes(env: Env, problems: Problems): readonly LxdNodeConfig[] {
  const raw = env['LXD_NODES'];
  if (raw === undefined || raw.trim() === '') return DEFAULT_LXD_NODES;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    problems.add(`LXD_NODES is not valid JSON: ${(err as Error).message}`);
    return DEFAULT_LXD_NODES;
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    problems.add('LXD_NODES must be a non-empty JSON array');
    return DEFAULT_LXD_NODES;
  }

  const nodes: LxdNodeConfig[] = [];
  parsed.forEach((entry, index) => {
    if (typeof entry !== 'object' || entry === null) {
      problems.add(`LXD_NODES[${index}] must be an object`);
      return;
    }
    const record = entry as Record<string, unknown>;
    const id = typeof record['id'] === 'string' ? record['id'] : '';
    const url = typeof record['url'] === 'string' ? record['url'] : '';
    const transport = record['transport'];

    if (id === '') problems.add(`LXD_NODES[${index}].id is required`);
    if (url === '') problems.add(`LXD_NODES[${index}].url is required`);
    if (transport !== 'tls' && transport !== 'ssh') {
      problems.add(`LXD_NODES[${index}].transport must be "tls" or "ssh"`);
      return;
    }

    let ssh: LxdSshTarget | undefined;
    if (transport === 'ssh') {
      const sshRaw = record['ssh'];
      if (typeof sshRaw !== 'object' || sshRaw === null) {
        problems.add(`LXD_NODES[${index}].ssh {host,user} is required for transport "ssh"`);
      } else {
        const sshRecord = sshRaw as Record<string, unknown>;
        const host = typeof sshRecord['host'] === 'string' ? sshRecord['host'] : '';
        const user = typeof sshRecord['user'] === 'string' ? sshRecord['user'] : 'amd';
        if (host === '') problems.add(`LXD_NODES[${index}].ssh.host is required`);
        ssh = { host, user };
      }
    }

    nodes.push({ id, url, transport, ...(ssh ? { ssh } : {}) });
  });

  return nodes.length > 0 ? nodes : DEFAULT_LXD_NODES;
}

export function loadConfig(env: Env = process.env): AppConfig {
  const problems = new Problems();

  const nodeEnvRaw = readString(env, 'NODE_ENV', problems, 'production');
  const nodeEnv: AppConfig['env'] =
    nodeEnvRaw === 'development' || nodeEnvRaw === 'test' ? nodeEnvRaw : 'production';

  const databaseUrl = readString(env, 'DATABASE_URL', problems);
  if (databaseUrl !== '' && !/^postgres(ql)?:\/\//.test(databaseUrl)) {
    problems.add('DATABASE_URL must be a postgres:// connection string');
  }

  const jwtSecret = readString(env, 'JWT_SECRET', problems);
  if (jwtSecret !== '' && jwtSecret.length < MIN_JWT_SECRET_CHARS) {
    problems.add(
      `JWT_SECRET must be at least ${MIN_JWT_SECRET_CHARS} characters (got ${jwtSecret.length}). Generate one with: openssl rand -hex 32`,
    );
  }

  const litellmUrl = readString(env, 'LITELLM_URL', problems, 'http://192.168.1.20:4000');
  const litellmMasterKey = readString(env, 'LITELLM_MASTER_KEY', problems);
  const prometheusUrl = readString(env, 'PROMETHEUS_URL', problems, 'http://192.168.1.25:9090');

  const corsOriginRaw = readString(env, 'CORS_ORIGIN', problems, 'http://192.168.1.25');
  const corsOrigins = corsOriginRaw
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin !== '');

  const accessTtlSec = readInt(env, 'JWT_TTL', problems, 900, { min: 60, max: 86_400 });
  const refreshTtlSec = readInt(env, 'REFRESH_TTL', problems, 604_800, { min: 300, max: 31_536_000 });
  const dbPoolMax = readInt(env, 'DB_POOL_MAX', problems, 10, { min: 1, max: 50 });
  const litellmTimeoutMs = readInt(env, 'LITELLM_TIMEOUT_MS', problems, 10_000, { min: 1_000, max: 60_000 });
  const spendLogLimit = readInt(env, 'SPEND_LOG_LIMIT', problems, 1_000, { min: 20, max: 10_000 });
  const prometheusTimeoutMs = readInt(env, 'PROMETHEUS_TIMEOUT_MS', problems, 10_000, { min: 1_000, max: 60_000 });
  const lxdTimeoutMs = readInt(env, 'LXD_TIMEOUT_MS', problems, 8_000, { min: 1_000, max: 30_000 });
  const lxdNodes = parseLxdNodes(env, problems);
  const host = readString(env, 'HOST', problems, '0.0.0.0');
  const port = readInt(env, 'PORT', problems, 8080, { min: 1, max: 65_535 });

  // Every value is read before this point, so one throw reports them all.
  problems.throwIfAny();

  return {
    env: nodeEnv,
    host,
    port,
    logLevel: readString(env, 'LOG_LEVEL', problems, 'info'),
    version: pkg.version ?? '0.0.0',

    databaseUrl,
    dbPoolMax,

    jwtSecret,
    accessTtlSec,
    refreshTtlSec,
    cookieSecure: readBool(
      env,
      'COOKIE_SECURE',
      // Only mark the refresh cookie Secure when every allowed origin is https —
      // the LAN deployment is plain http on 192.168.1.25 behind Traefik :8443.
      corsOrigins.length > 0 && corsOrigins.every((origin) => origin.startsWith('https://')),
    ),
    cookieName: 'omnitrix_refresh',

    litellm: {
      url: litellmUrl.replace(/\/+$/, ''),
      masterKey: litellmMasterKey,
      timeoutMs: litellmTimeoutMs,
      spendLogLimit,
    },

    prometheus: {
      url: prometheusUrl.replace(/\/+$/, ''),
      timeoutMs: prometheusTimeoutMs,
    },

    lxd: {
      certPath: readString(env, 'LXD_CERT', problems, '/etc/omnitrix/lxd-client.crt'),
      keyPath: readString(env, 'LXD_KEY', problems, '/etc/omnitrix/lxd-client.key'),
      timeoutMs: lxdTimeoutMs,
      nodes: lxdNodes,
      image: readString(env, 'LXD_IMAGE', problems, 'ubuntu:24.04'),
    },

    auditDir: readString(env, 'AUDIT_DIR', problems, '/var/lib/omnitrix/audit'),
    corsOrigins,
    jurisdiction: readString(env, 'SOVEREIGN_JURISDICTION', problems, 'ID'),
  };
}

let cached: AppConfig | null = null;

/** Lazily load and memoise config; throws a readable error on the first call. */
export function getConfig(): AppConfig {
  cached ??= loadConfig();
  return cached;
}

/** Test seam — drops the memoised config. */
export function resetConfigCache(): void {
  cached = null;
}
