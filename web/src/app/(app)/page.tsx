import type { Metadata } from "next";
import Link from "next/link";
import { apiGet, type Node } from "@/lib/api";
import { fmtGb, pct } from "@/lib/format";
import { PageHeader } from "@/components/page-header";
import { Kpi } from "@/components/kpi";
import { Panel } from "@/components/panel";
import { NodeCard } from "@/components/node-card";
import { Bar } from "@/components/bar";
import { Pill } from "@/components/pill";
import { ApiError, EmptyState } from "@/components/empty-state";

export const metadata: Metadata = { title: "Main dashboard" };

export default async function DashboardPage() {
  const fleet = await apiGet<Node[]>("/api/fleet");

  return (
    <div className="page">
      <PageHeader
        title="Main dashboard"
        lede="Ringkasan fleet AMD Ryzen AI Max+ 395 — kapasitas, beban GPU, daya, penyimpanan, dan penempatan model."
      >
        <Link className="btn primary" href="/deploy">
          Deploy model
        </Link>
      </PageHeader>

      {fleet.ok ? (
        <DashboardBody nodes={fleet.data} />
      ) : (
        <Panel>
          <ApiError message={fleet.error} />
        </Panel>
      )}
    </div>
  );
}

function DashboardBody({ nodes }: { nodes: Node[] }) {
  const online = nodes.filter((node) => node.status === "ok").length;
  const ramUsed = nodes.reduce((sum, node) => sum + node.ram_used, 0);
  const ramTotal = nodes.reduce((sum, node) => sum + node.ram_total, 0);
  const gpuUsed = nodes.reduce((sum, node) => sum + node.gpu_used, 0);
  const gpuTotal = nodes.reduce((sum, node) => sum + node.gpu_total, 0);
  const storageUsed = nodes.reduce((sum, node) => sum + node.storage_used, 0);
  const storageTotal = nodes.reduce((sum, node) => sum + node.storage_total, 0);
  const power = nodes.reduce((sum, node) => sum + node.power_w, 0);

  return (
    <>
      <div className="kpis">
        <Kpi
          label="Node online"
          value={online}
          unit={`/ ${nodes.length}`}
          sub={
            online === nodes.length
              ? "semua host merespons"
              : `${nodes.length - online} node tidak sehat`
          }
        />
        <Kpi
          label="RAM terpakai"
          value={fmtGb(ramUsed)}
          unit="GB"
          sub={`dari ${fmtGb(ramTotal)} GB · ${pct(ramUsed, ramTotal).toFixed(0)}%`}
        />
        <Kpi
          label="GPU (GTT)"
          value={fmtGb(gpuUsed)}
          unit="GB"
          sub={`dari ${fmtGb(gpuTotal)} GB · ${pct(gpuUsed, gpuTotal).toFixed(0)}%`}
        />
        <Kpi
          label="Daya total"
          value={power}
          unit="W"
          sub={
            nodes.length
              ? `rata-rata ${(power / nodes.length).toFixed(0)} W/node`
              : "belum ada node"
          }
        />
      </div>

      <Panel
        title="Fleet"
        actions={<Pill tone="neutral">{nodes.length} node</Pill>}
        meta="snapshot /api/fleet"
        flush
      >
        <div className="panel-body">
          {nodes.length === 0 ? (
            <EmptyState
              title="Belum ada node terdaftar"
              message="Control API merespons, tetapi daftar fleet kosong. Daftarkan node lewat API sebelum dashboard bisa menampilkan kapasitas."
            />
          ) : (
            <div className="fleet">
              {nodes.map((node) => (
                <NodeCard key={node.id} node={node} />
              ))}
            </div>
          )}
        </div>
      </Panel>

      <Panel title="Kapasitas agregat" meta="fleet saat ini">
        {nodes.length === 0 ? (
          <EmptyState
            title="Tidak ada kapasitas"
            message="Kapasitas agregat dihitung dari node yang dilaporkan control API."
          />
        ) : (
          <>
            <div className="metric">
              <div className="row">
                <span className="lbl">RAM terpakai</span>
                <span className="val">
                  {fmtGb(ramUsed)} / {fmtGb(ramTotal)} GB · {pct(ramUsed, ramTotal).toFixed(0)}%
                </span>
              </div>
              <Bar percent={pct(ramUsed, ramTotal)} />
            </div>
            <div className="metric">
              <div className="row">
                <span className="lbl">GPU · GTT</span>
                <span className="val">
                  {fmtGb(gpuUsed)} / {fmtGb(gpuTotal)} GB · {pct(gpuUsed, gpuTotal).toFixed(0)}%
                </span>
              </div>
              <Bar percent={pct(gpuUsed, gpuTotal)} />
            </div>
            <div className="metric">
              <div className="row">
                <span className="lbl">Storage</span>
                <span className="val">
                  {fmtGb(storageUsed)} / {fmtGb(storageTotal)} GB ·{" "}
                  {pct(storageUsed, storageTotal).toFixed(0)}%
                </span>
              </div>
              <Bar percent={pct(storageUsed, storageTotal)} />
            </div>
            <div className="node-foot">
              <span>
                Daya total <b>{power} W</b>
              </span>
              <span>
                Model terpasang <b>{nodes.filter((node) => node.model).length}</b>
              </span>
              <span>
                Instance dilaporkan{" "}
                <b>{nodes.reduce((sum, node) => sum + node.instances.length, 0)}</b>
              </span>
            </div>
          </>
        )}
      </Panel>

      <div className="note">
        <b>Snapshot, bukan riwayat.</b> Dashboard menampilkan nilai terakhir dari control API.
        Grafik historis per node belum diekspos kontrak API; sumbernya nanti query range
        Prometheus, bukan angka yang dikarang di UI.
      </div>
    </>
  );
}
