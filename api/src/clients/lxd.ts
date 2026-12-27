/**
 * LXD client — per-node transport selection.
 *
 *   node1..node3 : mTLS against the LXD REST API (client certificate, self-signed
 *                  server cert accepted via `rejectUnauthorized: false`; the
 *                  client cert itself is never disabled).
 *   node4        : the API answers `auth=untrusted` for our cert, so everything
 *                  goes through `ssh amd@192.168.1.12 lxc ...` instead.
 *
 * No function here throws because of a single unhealthy node: each returns a
 * `NodeOutcome` discriminated union, and the fleet route renders `{error}` for
 * that node while the rest of the grid stays alive.
 */

import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { Agent, request as httpsRequest } from 'node:https';

import { getConfig, type LxdNodeConfig } from '../config.js';
import { asArray, asRecord, asString, errorMessage, isRecord } from '../lib/errors.js';

export interface LxdInstance {
  readonly name: string;
  readonly status: string;
  readonly ip: string | null;
  readonly type: string;
}

export type NodeOutcome<T> =
  | { readonly ok: true; readonly value: T; readonly transport: 'tls' | 'ssh' }
  | { readonly ok: false; readonly error: string };

export interface CreateInstanceSpec {
  readonly name: string;
  readonly image: string;
  readonly config: Readonly<Record<string, string>>;
  readonly description?: string;
}

export interface LxdOperation {
  readonly id: string | null;
  /** true when the transport already waited for the operation (ssh/lxc launch). */
  readonly synchronous: boolean;
}

const agents = new Map<string, Agent>();

export function findNode(nodeId: string): LxdNodeConfig | undefined {
  return getConfig().lxd.nodes.find((node) => node.id === nodeId);
}

export function nodeIds(): string[] {
  return getConfig().lxd.nodes.map((node) => node.id);
}

/* ------------------------------------------------------------------ */
/* transports                                                          */
/* ------------------------------------------------------------------ */

async function agentFor(node: LxdNodeConfig): Promise<Agent> {
  const existing = agents.get(node.id);
  if (existing !== undefined) return existing;

  const { certPath, keyPath } = getConfig().lxd;
  const [cert, key] = await Promise.all([readFile(certPath), readFile(keyPath)]);
  const agent = new Agent({
    cert,
    key,
    // LXD serves a self-signed certificate on 8443. Accept it, but keep presenting
    // the client certificate — that is what authorises us.
    rejectUnauthorized: false,
    keepAlive: true,
    maxSockets: 4,
  });
  agents.set(node.id, agent);
  return agent;
}

interface RawResponse {
  readonly status: number;
  readonly body: string;
}

function httpsCall(
  node: LxdNodeConfig,
  agent: Agent,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: string,
  body: unknown,
  timeoutMs: number,
): Promise<RawResponse> {
  return new Promise<RawResponse>((resolve, reject) => {
    const url = new URL(`${node.url}${path}`);
    const payload = body === undefined ? undefined : JSON.stringify(body);

    const req = httpsRequest(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port === '' ? 8443 : Number(url.port),
        path: `${url.pathname}${url.search}`,
        method,
        agent,
        timeout: timeoutMs,
        headers: {
          accept: 'application/json',
          ...(payload === undefined
            ? {}
            : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }),
        );
        res.on('error', reject);
      },
    );

    req.on('timeout', () => req.destroy(new Error(`timeout after ${timeoutMs} ms`)));
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

async function sshCall(
  node: LxdNodeConfig,
  args: readonly string[],
  timeoutMs: number,
): Promise<string> {
  if (node.ssh === undefined) throw new Error(`node ${node.id} has no ssh target configured`);
  const target = node.ssh;

  return new Promise<string>((resolve, reject) => {
    execFile(
      'ssh',
      [
        '-o',
        'BatchMode=yes',
        '-o',
        `ConnectTimeout=${Math.max(1, Math.ceil(timeoutMs / 1000))}`,
        '-o',
        'StrictHostKeyChecking=accept-new',
        `${target.user}@${target.host}`,
        ...args,
      ],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(stderr.trim() !== '' ? stderr.trim() : err.message));
          return;
        }
        resolve(stdout);
      },
    );
  });
}

/** unwrap LXD's `{type,status,status_code,metadata}` envelope. */
function unwrapSync(raw: RawResponse): unknown {
  if (raw.status === 0) throw new Error('no response');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.body);
  } catch {
    throw new Error(`LXD returned non-JSON (HTTP ${raw.status})`);
  }
  const record = asRecord(parsed);
  const code = record['status_code'];
  if (typeof code === 'number' && code >= 400) {
    throw new Error(asString(record['error'], `LXD error ${code}`));
  }
  if (raw.status >= 400) throw new Error(`LXD returned HTTP ${raw.status}`);
  return record['metadata'];
}

function extractIp(raw: unknown): string | null {
  const record = asRecord(raw);
  const state = asRecord(record['state']);
  const network = asRecord(state['network']);

  for (const iface of Object.values(network)) {
    const ifaceRecord = asRecord(iface);
    for (const address of asArray(ifaceRecord['addresses'])) {
      const entry = asRecord(address);
      if (asString(entry['family']) !== 'inet') continue;
      const ip = asString(entry['address']);
      if (ip === '' || ip.startsWith('127.') || ip.startsWith('169.254.')) continue;
      const scope = asString(entry['scope'], 'global');
      if (scope !== 'global') continue;
      return ip;
    }
  }

  // Fall back to the legacy `state.network` string form or a top-level ip field.
  const legacy = asString(record['ip'], '');
  return legacy === '' ? null : legacy;
}

function parseInstance(raw: unknown): LxdInstance | null {
  const record = asRecord(raw);
  const name = asString(record['name']);
  if (name === '') return null;
  return {
    name,
    status: asString(record['status'], asString(asRecord(record['state'])['status'], 'Unknown')),
    ip: extractIp(record),
    type: asString(record['type'], 'container'),
  };
}

/* ------------------------------------------------------------------ */
/* public API                                                          */
/* ------------------------------------------------------------------ */

/** GET /1.0/instances?recursion=1 (or `lxc list --format=json` over ssh). */
export async function listInstances(nodeId: string): Promise<NodeOutcome<LxdInstance[]>> {
  const node = findNode(nodeId);
  if (node === undefined) return { ok: false, error: `unknown node "${nodeId}"` };

  const timeoutMs = getConfig().lxd.timeoutMs;

  try {
    if (node.transport === 'ssh') {
      const stdout = await sshCall(node, ['lxc', 'list', '--format=json'], timeoutMs);
      const parsed: unknown = JSON.parse(stdout);
      const instances = asArray(parsed)
        .map(parseInstance)
        .filter((instance): instance is LxdInstance => instance !== null);
      return { ok: true, value: instances, transport: 'ssh' };
    }

    const agent = await agentFor(node);
    const raw = await httpsCall(node, agent, 'GET', '/1.0/instances?recursion=1', undefined, timeoutMs);
    const metadata = unwrapSync(raw);
    const instances = asArray(metadata)
      .map(parseInstance)
      .filter((instance): instance is LxdInstance => instance !== null);
    return { ok: true, value: instances, transport: 'tls' };
  } catch (err) {
    const prefix = node.transport === 'ssh' ? 'ssh' : 'tls';
    return { ok: false, error: `${prefix}: ${errorMessage(err)}` };
  }
}

/** POST /1.0/instances — returns the background operation to wait on. */
export async function createInstance(
  nodeId: string,
  spec: CreateInstanceSpec,
): Promise<NodeOutcome<LxdOperation>> {
  const node = findNode(nodeId);
  if (node === undefined) return { ok: false, error: `unknown node "${nodeId}"` };

  const timeoutMs = getConfig().lxd.timeoutMs;

  try {
    if (node.transport === 'ssh') {
      const args = ['lxc', 'launch', spec.image, spec.name];
      for (const [key, value] of Object.entries(spec.config)) args.push('--config', `${key}=${value}`);
      await sshCall(node, args, Math.max(timeoutMs, 120_000));
      return { ok: true, value: { id: null, synchronous: true }, transport: 'ssh' };
    }

    const agent = await agentFor(node);
    const raw = await httpsCall(
      node,
      agent,
      'POST',
      '/1.0/instances',
      {
        name: spec.name,
        ...(spec.description === undefined ? {} : { description: spec.description }),
        source: { type: 'image', alias: spec.image },
        config: spec.config,
      },
      timeoutMs,
    );
    const metadata = asRecord(unwrapSync(raw));
    const operationUrl = asString(metadata['id'] ?? metadata['operation'], '');
    const operationId = operationUrl.split('/').filter((part) => part !== '').pop() ?? null;
    return { ok: true, value: { id: operationId, synchronous: false }, transport: 'tls' };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}

/** PUT /1.0/instances/:name/state {"action":"start"} */
export async function startInstance(nodeId: string, name: string): Promise<NodeOutcome<LxdOperation>> {
  const node = findNode(nodeId);
  if (node === undefined) return { ok: false, error: `unknown node "${nodeId}"` };

  const timeoutMs = getConfig().lxd.timeoutMs;

  try {
    if (node.transport === 'ssh') {
      await sshCall(node, ['lxc', 'start', name], Math.max(timeoutMs, 60_000));
      return { ok: true, value: { id: null, synchronous: true }, transport: 'ssh' };
    }

    const agent = await agentFor(node);
    const raw = await httpsCall(
      node,
      agent,
      'PUT',
      `/1.0/instances/${encodeURIComponent(name)}/state`,
      { action: 'start', timeout: 60, force: false },
      timeoutMs,
    );
    const metadata = asRecord(unwrapSync(raw));
    const operationId = asString(metadata['id'], '').split('/').pop() ?? null;
    return { ok: true, value: { id: operationId, synchronous: false }, transport: 'tls' };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}

/** GET /1.0/operations/:id/wait — blocks until the LXD task settles. */
export async function waitOperation(
  nodeId: string,
  operationId: string,
  timeoutMs = 300_000,
): Promise<NodeOutcome<{ status: string }>> {
  const node = findNode(nodeId);
  if (node === undefined) return { ok: false, error: `unknown node "${nodeId}"` };

  try {
    const agent = await agentFor(node);
    const raw = await httpsCall(
      node,
      agent,
      'GET',
      `/1.0/operations/${encodeURIComponent(operationId)}/wait`,
      undefined,
      timeoutMs,
    );
    const metadata = asRecord(unwrapSync(raw));
    return {
      ok: true,
      value: { status: asString(metadata['status'], 'Unknown') },
      transport: 'tls',
    };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}

/** GET /1.0/instances/:name — used to confirm an instance exists before deploy. */
export async function getInstance(nodeId: string, name: string): Promise<NodeOutcome<LxdInstance | null>> {
  const node = findNode(nodeId);
  if (node === undefined) return { ok: false, error: `unknown node "${nodeId}"` };

  try {
    const instances = await listInstances(nodeId);
    if (!instances.ok) return instances;
    const match = instances.value.find((instance) => instance.name === name);
    return { ok: true, value: match ?? null, transport: instances.transport };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}

/** True when the node answered over whatever transport is configured. */
export async function isReachable(nodeId: string): Promise<boolean> {
  const outcome = await listInstances(nodeId);
  return outcome.ok;
}

/** Test seam — drops cached TLS agents (cert rotation, unit tests). */
export function resetAgents(): void {
  for (const agent of agents.values()) agent.destroy();
  agents.clear();
}

// Kept for callers that want a raw ssh escape hatch (node4 diagnostics).
export async function sshValue(nodeId: string, args: readonly string[]): Promise<NodeOutcome<string>> {
  const node = findNode(nodeId);
  if (node === undefined) return { ok: false, error: `unknown node "${nodeId}"` };
  if (node.ssh === undefined) return { ok: false, error: `node ${nodeId} is not ssh-managed` };
  try {
    const output = await sshCall(node, args, getConfig().lxd.timeoutMs);
    return { ok: true, value: output, transport: 'ssh' };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}

// Re-exported for callers that only need a shape check.
export function isNodeOutcome(value: unknown): boolean {
  return isRecord(value) && typeof value['ok'] === 'boolean';
}
