"use client";

import { useEffect, useState } from "react";
import type { Deployment, DeployPreflight, Model, Node } from "@/lib/api";
import { fmtGb, fmtInt, fmtRelative } from "@/lib/format";
import { Panel } from "./panel";
import { Status } from "./pill";

type Step = 1 | 2 | 3;

const TERMINAL = /done|success|complete|failed|error|cancel/i;

function isTerminal(status: string): boolean {
  return TERMINAL.test(status);
}

async function readJson(res: Response): Promise<unknown> {
  return res.json().catch(() => null);
}

function messageOf(body: unknown, fallback: string): string {
  if (body && typeof body === "object" && "message" in body) {
    return String((body as { message: unknown }).message);
  }
  return fallback;
}

export function DeployWizard({ nodes, models }: { nodes: Node[]; models: Model[] }) {
  const [step, setStep] = useState<Step>(1);
  const [nodeId, setNodeId] = useState<string | null>(null);
  const [modelId, setModelId] = useState<string | null>(null);
  const [lanIp, setLanIp] = useState("");
  const [ctx, setCtx] = useState("");
  const [port, setPort] = useState("8080");
  const [flags, setFlags] = useState("-ngl 99");

  const [preflight, setPreflight] = useState<DeployPreflight | null>(null);
  const [preflightError, setPreflightError] = useState<string | null>(null);

  const [deploymentId, setDeploymentId] = useState<string | null>(null);
  const [deployment, setDeployment] = useState<Deployment | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [log, setLog] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const node = nodes.find((item) => item.id === nodeId) ?? null;
  const model = models.find((item) => item.id === modelId) ?? null;
  const modelName = model?.name ?? null;
  const running = pending || (status !== null && !isTerminal(status));
  const external = model?.residency === "external";

  useEffect(() => {
    if (step !== 3 || !nodeId || !modelName) return;
    let cancelled = false;
    setPreflight(null);
    setPreflightError(null);

    const url = `/api/deploy/preflight?node=${encodeURIComponent(nodeId)}&model=${encodeURIComponent(modelName)}`;
    fetch(url)
      .then(async (res) => {
        const body = await readJson(res);
        if (!res.ok) throw new Error(messageOf(body, `Preflight gagal (${res.status}).`));
        return body as DeployPreflight;
      })
      .then((data) => {
        if (!cancelled) setPreflight(data);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setPreflightError(err instanceof Error ? err.message : "Preflight gagal.");
        }
      });

    return () => {
      cancelled = true;
    };
  }, [step, nodeId, modelName]);

  useEffect(() => {
    if (!deploymentId) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    async function poll() {
      try {
        const res = await fetch(`/api/deploy/${encodeURIComponent(deploymentId ?? "")}`);
        const body = await readJson(res);
        if (cancelled) return;
        if (!res.ok) {
          setError(messageOf(body, `Status deploy gagal dibaca (${res.status}).`));
          return;
        }
        const data = body as Deployment;
        setDeployment(data);
        setStatus(data.status);
        setLog(Array.isArray(data.log) ? data.log : []);
        if (!isTerminal(data.status)) {
          timer = setTimeout(poll, 2000);
        }
      } catch {
        if (!cancelled) setError("Tidak dapat membaca status deployment.");
      }
    }

    timer = setTimeout(poll, 1000);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [deploymentId]);

  function chooseNode(id: string) {
    setNodeId(id);
  }

  function chooseModel(next: Model) {
    setModelId(next.id);
    setCtx(String(next.ctx));
  }

  async function startDeploy() {
    if (!node || !model) return;
    setPending(true);
    setError(null);
    setLog([]);
    setDeployment(null);
    setStatus("queued");
    try {
      const res = await fetch("/api/deploy", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          node: node.id,
          model: model.name,
          lan_ip: lanIp.trim(),
          ctx: Number(ctx) || model.ctx,
          port: Number(port) || 8080,
          flags,
        }),
      });
      const body = await readJson(res);
      if (!res.ok) {
        setError(messageOf(body, `Deploy ditolak (${res.status}).`));
        setStatus(null);
        return;
      }
      const data = body as { deployment_id: string; status: string };
      setDeploymentId(data.deployment_id);
      setStatus(data.status);
      setLog([`[${new Date().toISOString()}] deployment ${data.deployment_id} dibuat`]);
    } catch {
      setError("Tidak dapat menghubungi control API.");
      setStatus(null);
    } finally {
      setPending(false);
    }
  }

  const canNext = step === 1 ? Boolean(nodeId) : step === 2 ? Boolean(modelId) : true;

  return (
    <>
      <nav className="steps" aria-label="Langkah deploy">
        {[
          { n: 1 as Step, label: "Pilih node" },
          { n: 2 as Step, label: "Pilih model" },
          { n: 3 as Step, label: "Deploy" },
        ].map((item) => (
          <div
            key={item.n}
            className={`step ${step === item.n ? "active" : ""} ${step > item.n ? "done" : ""}`}
            aria-current={step === item.n ? "step" : undefined}
          >
            <span className="n">{step > item.n ? "✓" : item.n}</span>
            {item.label}
          </div>
        ))}
      </nav>

      <Panel
        title={step === 1 ? "Pilih node target" : step === 2 ? "Pilih model" : "Review & deploy"}
      >
        {step === 1 ? (
          <div className="pick" role="group" aria-label="Node target">
            {nodes.length === 0 ? (
              <p style={{ color: "var(--text-muted)" }}>Tidak ada node terdaftar.</p>
            ) : (
              nodes.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className="card-pick"
                  aria-pressed={item.id === nodeId}
                  onClick={() => chooseNode(item.id)}
                >
                  <span className="t">
                    {item.id} <Status status={item.status} />
                  </span>
                  <span className="d">
                    {item.host} · {item.ip}
                  </span>
                  <span className="m">
                    RAM {fmtGb(item.ram_used)}/{fmtGb(item.ram_total)} GB · GPU{" "}
                    {fmtGb(item.gpu_used)}/{fmtGb(item.gpu_total)} GB
                  </span>
                </button>
              ))
            )}
          </div>
        ) : null}

        {step === 2 ? (
          <>
            <div className="pick" role="group" aria-label="Model yang akan dideploy">
              {models.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className="card-pick"
                  aria-pressed={item.id === modelId}
                  onClick={() => chooseModel(item)}
                >
                  <span className="t">
                    {item.name}{" "}
                    <span className={`pill ${item.residency === "local" ? "neutral" : "warn"}`}>
                      {item.residency === "local" ? "lokal" : "keluar"}
                    </span>
                  </span>
                  <span className="d">{item.id}</span>
                  <span className="m">
                    {item.residency === "local"
                      ? `${item.size_gb ? `${item.size_gb} GB · ` : ""}${item.provider}`
                      : `API · ${item.provider}`}{" "}
                    · ctx {fmtInt(item.ctx)}
                  </span>
                </button>
              ))}
            </div>

            {external && model ? (
              <div className="note warn" style={{ marginTop: 14 }} role="alert">
                <b>Data keluar dari premises.</b> {model.name} dieksekusi di penyedia
                eksternal ({model.provider}). Prompt, output, dan metadata request akan
                meninggalkan yurisdiksi on-premise. Pilih model lokal bila itu tidak
                diperbolehkan.
              </div>
            ) : null}
          </>
        ) : null}

        {step === 3 && model && node ? (
          <>
            <div className="table-wrap">
              <table style={{ marginBottom: 14 }}>
                <caption className="sr-only">Ringkasan deployment</caption>
                <tbody>
                  <tr>
                    <th scope="row" style={{ width: 150, color: "var(--text-muted)", fontWeight: 400 }}>
                      Node
                    </th>
                    <td className="m">
                      {node.id} · {node.host} · {node.ip}
                    </td>
                  </tr>
                  <tr>
                    <th scope="row" style={{ color: "var(--text-muted)", fontWeight: 400 }}>
                      Model
                    </th>
                    <td className="m">
                      {model.name} <span style={{ color: "var(--text-dim)" }}>· {model.id}</span>
                    </td>
                  </tr>
                  <tr>
                    <th scope="row" style={{ color: "var(--text-muted)", fontWeight: 400 }}>
                      Runtime
                    </th>
                    <td className="m">Vulkan / RADV · gfx1151 · {flags || "default"}</td>
                  </tr>
                  <tr>
                    <th scope="row" style={{ color: "var(--text-muted)", fontWeight: 400 }}>
                      Residency
                    </th>
                    <td>
                      {external ? (
                        <span className="residency out">⚠ keluar ke penyedia eksternal</span>
                      ) : (
                        <span className="residency in">✓ tetap di on-premise</span>
                      )}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>

            <div className="grid2">
              <div className="f">
                <label htmlFor="lan-ip">LAN IP instance</label>
                <input
                  id="lan-ip"
                  value={lanIp}
                  onChange={(event) => setLanIp(event.target.value)}
                  placeholder="10.15.47.50"
                  inputMode="decimal"
                  required
                />
                <div className="hint">Alamat statis di bridge LXD (netplan cloud-init).</div>
              </div>
              <div className="f">
                <label htmlFor="ctx">Context length</label>
                <input
                  id="ctx"
                  value={ctx}
                  onChange={(event) => setCtx(event.target.value)}
                  inputMode="numeric"
                />
              </div>
              <div className="f">
                <label htmlFor="port">Port inference</label>
                <input
                  id="port"
                  value={port}
                  onChange={(event) => setPort(event.target.value)}
                  inputMode="numeric"
                />
              </div>
              <div className="f">
                <label htmlFor="flags">Flag runtime</label>
                <input
                  id="flags"
                  value={flags}
                  onChange={(event) => setFlags(event.target.value)}
                />
              </div>
            </div>

            {preflightError ? (
              <div className="note warn" role="alert">
                <b>Preflight gagal.</b> {preflightError}
              </div>
            ) : preflight ? (
              <div className={preflight.ok ? "note" : "note warn"} role="status">
                <b>{preflight.ok ? "Preflight lolos." : "Preflight menolak."}</b>{" "}
                {preflight.ok
                  ? "Node punya kapasitas dan model tersedia di repo lokal."
                  : preflight.reasons.join(" · ")}
              </div>
            ) : (
              <div className="note" role="status">
                Memeriksa preflight…
              </div>
            )}

            {external ? (
              <div className="note warn" style={{ marginTop: 12 }}>
                <b>Peringatan residency.</b> Data keluar dari premises — model eksternal
                tidak boleh menerima data yang diklasifikasikan internal.
              </div>
            ) : null}

            {error ? (
              <div className="note warn" style={{ marginTop: 12 }} role="alert">
                <b>Deploy gagal.</b> {error}
              </div>
            ) : null}

            <div className="log" style={{ marginTop: 14 }} aria-live="polite">
              {log.length === 0 ? (
                <div>Menunggu perintah…</div>
              ) : (
                log.map((line, index) => <div key={`${index}-${line.slice(0, 12)}`}>{line}</div>)
              )}
            </div>

            {deployment ? (
              <div className="axis" style={{ marginTop: 6 }}>
                <span>
                  status {deployment.status} · step {deployment.step}
                </span>
                <span>{fmtRelative(deployment.created_at)}</span>
              </div>
            ) : null}
          </>
        ) : null}

        <div className="deploy-foot">
          <button
            type="button"
            className="btn"
            onClick={() => setStep((current) => (current > 1 ? ((current - 1) as Step) : current))}
            disabled={step === 1 || running}
          >
            Kembali
          </button>
          {step < 3 ? (
            <button
              type="button"
              className="btn primary"
              onClick={() => setStep((current) => (current < 3 ? ((current + 1) as Step) : current))}
              disabled={!canNext}
            >
              Lanjut
            </button>
          ) : (
            <button
              type="button"
              className="btn primary"
              onClick={startDeploy}
              disabled={running || !lanIp.trim()}
              title={!lanIp.trim() ? "Isi LAN IP instance dulu" : undefined}
            >
              {running ? "Mendeploy…" : deploymentId ? "Deploy ulang" : "Deploy sekarang"}
            </button>
          )}
        </div>
      </Panel>
    </>
  );
}
