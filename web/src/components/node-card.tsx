import { pct } from "@/lib/format";
import type { Node } from "@/lib/api";
import { Bar } from "./bar";
import { Pill, Status } from "./pill";
import { fmtGb } from "@/lib/format";

export function NodeCard({ node }: { node: Node }) {
  const ram = pct(node.ram_used, node.ram_total);
  const gpu = pct(node.gpu_used, node.gpu_total);
  const storage = pct(node.storage_used, node.storage_total);

  return (
    <article className={`node ${node.status}`} aria-label={`Node ${node.id}`}>
      <div className="node-top">
        <span className="id">{node.id}</span>
        <span className="host">{node.host}</span>
        <Status status={node.status} />
      </div>

      <div className="metric">
        <div className="row">
          <span className="lbl">RAM</span>
          <span className="val">
            {fmtGb(node.ram_used)} / {fmtGb(node.ram_total)} GB
          </span>
        </div>
        <Bar percent={ram} />
      </div>

      <div className="metric">
        <div className="row">
          <span className="lbl">GPU · GTT</span>
          <span className="val">
            {fmtGb(node.gpu_used)} / {fmtGb(node.gpu_total)} GB
          </span>
        </div>
        <Bar percent={gpu} />
      </div>

      <div className="metric">
        <div className="row">
          <span className="lbl">Storage</span>
          <span className="val">
            {fmtGb(node.storage_used)} / {fmtGb(node.storage_total)} GB
          </span>
        </div>
        <Bar percent={storage} />
      </div>

      <div className="node-foot">
        <span>
          Daya <b>{node.power_w} W</b>
        </span>
        <span>
          CPU <b>{node.cpu_pct}%</b>
        </span>
        <span>
          {node.model ? (
            <b className="mono">{node.model}</b>
          ) : (
            <span>tanpa model</span>
          )}
        </span>
        <span>
          Residency{" "}
          {node.residency === "local" ? (
            <Pill tone="ok">lokal</Pill>
          ) : (
            <Pill tone="warn">keluar</Pill>
          )}
        </span>
      </div>
    </article>
  );
}
