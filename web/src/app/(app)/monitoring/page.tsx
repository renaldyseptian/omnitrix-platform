import type { Metadata } from "next";
import { apiGet, type Node } from "@/lib/api";
import { fmtGb, pct } from "@/lib/format";
import { PageHeader } from "@/components/page-header";
import { Panel } from "@/components/panel";
import { Status } from "@/components/pill";
import { ApiError, EmptyState } from "@/components/empty-state";

export const metadata: Metadata = { title: "Monitoring" };

export default async function MonitoringPage() {
  const fleet = await apiGet<Node[]>("/api/fleet");

  return (
    <div className="page">
      <PageHeader
        title="Monitoring"
        lede="Per node: RAM, GPU (gaya Radeontop), daya, dan penyimpanan. Nilai dari snapshot control API."
      />

      {!fleet.ok ? (
        <Panel>
          <ApiError message={fleet.error} />
        </Panel>
      ) : fleet.data.length === 0 ? (
        <Panel>
          <EmptyState
            title="Belum ada node"
            message="Tidak ada node yang dilaporkan, jadi belum ada metrik untuk ditampilkan."
          />
        </Panel>
      ) : (
        <div className="mon-grid">
          {fleet.data.map((node) => (
            <Panel
              key={node.id}
              title={node.id}
              meta={`${node.host} · ${node.ip}`}
              actions={<Status status={node.status} />}
            >
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                <MetricBlock
                  title="RAM usage"
                  value={`${fmtGb(node.ram_used)} / ${fmtGb(node.ram_total)} GB`}
                  percent={pct(node.ram_used, node.ram_total)}
                  color="var(--accent)"
                />
                <MetricBlock
                  title="GPU usage"
                  value={`${fmtGb(node.gpu_used)} / ${fmtGb(node.gpu_total)} GB`}
                  percent={pct(node.gpu_used, node.gpu_total)}
                  color="var(--ok)"
                />
                <MetricBlock
                  title="Power usage"
                  value={`${node.power_w} W`}
                  percent={pct(node.power_w, 120)}
                  color="var(--warn)"
                />
                <MetricBlock
                  title="Storage usage"
                  value={`${fmtGb(node.storage_used)} / ${fmtGb(node.storage_total)} GB`}
                  percent={pct(node.storage_used, node.storage_total)}
                  color="var(--text-muted)"
                />
              </div>
              <div className="node-foot">
                <span>
                  CPU <b>{node.cpu_pct}%</b>
                </span>
                <span>
                  Role <b>{node.role}</b>
                </span>
                <span>
                  Model <b>{node.model ?? "—"}</b>
                </span>
              </div>
            </Panel>
          ))}
        </div>
      )}

      <div className="note warn">
        <b>Riwayat belum tersambung.</b> Kontrak API hanya memberi metrik saat ini
        (<span className="mono">GET /api/fleet</span>). Grafik time-series per node butuh
        query range Prometheus dan belum diekspos; halaman ini tidak menggambar sparkline
        sintetis.
      </div>
    </div>
  );
}

function MetricBlock({
  title,
  value,
  percent,
  color,
}: {
  title: string;
  value: string;
  percent: number;
  color: string;
}) {
  return (
    <div className="mon">
      <div className="h">
        {title}
        <span className="val">{value}</span>
      </div>
      <div className="c">
        <div className="bar" role="presentation" style={{ height: 10 }}>
          <i style={{ width: `${Math.min(100, percent)}%`, background: color }} />
        </div>
        <div className="axis">
          <span>{percent.toFixed(0)}% kapasitas</span>
          <span>sekarang</span>
        </div>
      </div>
    </div>
  );
}
