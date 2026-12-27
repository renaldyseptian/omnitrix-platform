import { cookies } from "next/headers";

/**
 * Typed, server-only client for the OMNITRIX control API (CONTRACTS.md §C).
 *
 * Everything here runs on the Next.js server. The browser never learns the API
 * host, the JWT, or the LiteLLM master key — it only holds an httpOnly session
 * cookie. Callers get a discriminated result instead of thrown errors so every
 * screen can render an honest empty/error state.
 */

export const TOKEN_COOKIE = "omx_token";
export const REFRESH_COOKIE = "omx_refresh";

const API_BASE = process.env.API_BASE_URL ?? "http://api:8080";
const TIMEOUT_MS = 8000;

export type ApiResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: string; status: number };

/* ---------------------------------- types --------------------------------- */

export type User = {
  id: string;
  email: string;
  name?: string;
  role: string;
  teams?: Team[];
};

export type Team = {
  id: string;
  name: string;
  budget_usd?: number | null;
  created_at?: string;
};

export type NodeStatus = "ok" | "warn" | "crit" | "offline";
export type Residency = "local" | "external";

export type NodeInstance = {
  name: string;
  status: string;
  ip: string | null;
};

export type Node = {
  id: string;
  host: string;
  role: "control" | "worker";
  ip: string;
  cpu_pct: number;
  ram_used: number;
  ram_total: number;
  gpu_used: number;
  gpu_total: number;
  power_w: number;
  storage_used: number;
  storage_total: number;
  model: string | null;
  status: NodeStatus;
  residency: Residency;
  instances: NodeInstance[];
};

export type SpendSummary = {
  requests: number;
  tokens_in: number;
  tokens_out: number;
  spend: number;
  latency_p50?: number;
  latency_p95?: number;
  cached_tokens?: number | null;
  reasoning_tokens?: number | null;
};

export type TimeseriesPoint = {
  t: string;
  model: string;
  tokens_in: number;
  tokens_out: number;
};

export type Timeseries = { points: TimeseriesPoint[] };

export type ModelSpend = {
  model: string;
  requests: number;
  tokens: number;
  spend: number;
};

export type KeySpend = {
  key_alias: string;
  requests: number;
  tokens: number;
  spend: number;
};

export type SpendRow = {
  request_id: string;
  model: string;
  key_alias: string;
  prompt_tokens: number;
  completion_tokens: number;
  latency_ms: number;
  spend: number;
  at: string;
  cached_tokens?: number | null;
  reasoning_tokens?: number | null;
};

export type Model = {
  id: string;
  name: string;
  provider: "local" | "external";
  size_gb?: number;
  ctx: number;
  residency: Residency;
  status: "ok" | "degraded";
};

export type KeyRow = {
  id: string;
  alias: string;
  key_suffix: string;
  models: string[];
  budget: number | null;
  spend: number;
  rpm: number | null;
  expires_at: string | null;
  status: "active" | "blocked" | "expired";
};

export type UserRow = {
  id: string;
  email: string;
  name?: string;
  role: string;
  team_id?: string | null;
  is_active?: boolean;
  created_at?: string;
  last_login_at?: string | null;
};

export type AuditEvent = {
  id: string;
  at: string;
  actor: string;
  action: string;
  object: string;
  result: "ok" | "fail";
  ip: string;
  detail?: unknown;
};

export type DeployPreflight = { ok: boolean; reasons: string[] };

export type Deployment = {
  id: string;
  status: string;
  step: string;
  log: string[];
  created_at: string;
};

export type PosturePillar = {
  key: string;
  label: string;
  status: string;
  evidence: string;
};

export type SovereignPosture = { pillars: PosturePillar[] };

export type ModelResidency = {
  model: string;
  location: string;
  jurisdiction: string;
  egress: boolean;
};

export type Health = {
  status: string;
  db: string;
  litellm: string;
  prometheus: string;
  version: string;
};

export type LoginResponse = {
  token: string;
  refresh: string;
  user: User;
};

/* -------------------------------- transport ------------------------------- */

function describeStatus(status: number): string {
  if (status === 401) return "Sesi berakhir atau tidak sah (401).";
  if (status === 403) return "Peran ini tidak diizinkan untuk aksi tersebut (403).";
  if (status === 404) return "Endpoint belum tersedia di control API (404).";
  if (status >= 500) return `Control API gagal merespons (${status}).`;
  return `Control API menolak permintaan (${status}).`;
}

async function readToken(): Promise<string | null> {
  const store = await cookies();
  return store.get(TOKEN_COOKIE)?.value ?? null;
}

function joinUrl(path: string): string {
  const base = API_BASE.replace(/\/+$/, "");
  return `${base}${path.startsWith("/") ? path : `/${path}`}`;
}

async function request<T>(
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
  tokenOverride?: string | null,
): Promise<ApiResult<T>> {
  const token = tokenOverride === undefined ? await readToken() : tokenOverride;

  const headers: Record<string, string> = { accept: "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";

  let res: Response;
  try {
    res = await fetch(joinUrl(path), {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    return {
      ok: false,
      status: 0,
      error: `Control API tidak dapat dijangkau di ${API_BASE}.`,
    };
  }

  if (res.status === 204) {
    return { ok: true, data: undefined as T };
  }

  const text = await res.text();
  let parsed: unknown = undefined;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }

  if (!res.ok) {
    const detail =
      parsed && typeof parsed === "object" && "message" in parsed
        ? String((parsed as { message: unknown }).message)
        : parsed && typeof parsed === "object" && "error" in parsed
          ? String((parsed as { error: unknown }).error)
          : null;
    return {
      ok: false,
      status: res.status,
      error: detail ? `${describeStatus(res.status)} — ${detail}` : describeStatus(res.status),
    };
  }

  return { ok: true, data: parsed as T };
}

export function apiGet<T>(path: string): Promise<ApiResult<T>> {
  return request<T>("GET", path);
}

export function apiSend<T>(
  method: "POST" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
): Promise<ApiResult<T>> {
  return request<T>(method, path, body);
}

/** Fetches a plain-text resource (e.g. the JSONL audit export). */
export async function apiText(path: string): Promise<ApiResult<string>> {
  const token = await readToken();
  const headers: Record<string, string> = { accept: "text/plain" };
  if (token) headers.authorization = `Bearer ${token}`;

  let res: Response;
  try {
    res = await fetch(joinUrl(path), {
      headers,
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    return {
      ok: false,
      status: 0,
      error: `Control API tidak dapat dijangkau di ${API_BASE}.`,
    };
  }

  if (!res.ok) {
    return { ok: false, status: res.status, error: describeStatus(res.status) };
  }

  return { ok: true, data: await res.text() };
}

/* ---------------------------------- auth ---------------------------------- */

/** Exchanges credentials for a token pair. Used by the /api/auth/login route. */
export async function apiLogin(email: string, password: string): Promise<ApiResult<LoginResponse>> {
  return request<LoginResponse>(
    "POST",
    "/api/auth/login",
    { email, password },
    null,
  );
}

export async function apiLogout(): Promise<ApiResult<void>> {
  return request<void>("POST", "/api/auth/logout", {});
}

export async function apiMe(): Promise<ApiResult<User>> {
  return request<User>("GET", "/api/auth/me");
}
