import type { Metadata } from "next";
import Link from "next/link";
import { apiGet, type Node } from "@/lib/api";
import { fmtGb, pct } from "@/lib/format";
import { PageHeader } from "@/components/page-header";
import { Panel } from "@/components/panel";
import { Status } from "@/components/pill";
import { ApiError, EmptyState } from "@/components/empty-state";

export const metadata: Metadata = { title: "Cluster" };

export default async function ClusterPage() {
  const fleet = await apiGet<Node[]>("/api/fleet");

  const instances = fleet.ok
    ? fleet.data.flatMap((node) =>
        node.instances.map((instance) => ({ node: node.id, ...instance })),
      )
    : [];

  return (
    <div className="page">
      <PageHeader
        title="Cluster"
        lede="Empat host standalone LXD — tanpa MicroCloud, tanpa Ceph. Status per node dan instance yang dilaporkan."
      >
        <Link className="btn" href="/deploy">
          Deploy model
        </Link>
      </PageHeader>

      {!fleet.ok ? (
        <Panel>
          <ApiError message={fleet.error} />
        </Panel>
      ) : (
        <>
          <Panel
            title="Node"
            meta={`${fleet.data.length} host`}
            actions={<span className="pill neutral">{fleet.data.length} node</span>}
            flush
          >
            {fleet.data.length === 0 ? (
              <EmptyState
                title="Fleet kosong"
                message="Belum ada host LXD yang terdaftar di control API."
              />
            ) : (
              <div className="table-wrap">
                <table>
                  <caption className="sr-only">Daftar node LXD dan kapasitasnya</caption>
                  <thead>
                    <tr>
                      <th scope="col">Node</th>
                      <th scope="col">Host</th>
                      <th scope="col">Role</th>
                      <th scope="col">IP</th>
                      <th scope="col" className="r">
                        CPU
                      </th>
                      <th scope="col" className="r">
                        RAM
                      </th>
                      <th scope="col" className="r">
                        GPU
                      </th>
                      <th scope="col">Model</th>
                      <th scope="col">Residency</th>
                      <th scope="col">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {fleet.data.map((node) => (
                      <tr key={node.id}>
                        <td>
                          <b>{node.id}</b>
                        </td>
                        <td className="m">{node.host}</td>
                        <td>{node.role}</td>
                        <td className="m">{node.ip}</td>
                        <td className="r">{node.cpu_pct}%</td>
                        <td className="r">
                          {fmtGb(node.ram_used)}/{fmtGb(node.ram_total)}
                        </td>
                        <td className="r">
                          {fmtGb(node.gpu_used)}/{fmtGb(node.gpu_total)}
                        </td>
                        <td>
                          {node.model ? (
                            <span className="tag">{node.model}</span>
                          ) : (
                            <span style={{ color: "var(--text-dim)" }}>—</span>
                          )}
                        </td>
                        <td>
                          {node.residency === "local" ? (
                            <span className="residency in">✓ lokal</span>
                          ) : (
                            <span className="residency out">⚠ keluar</span>
                          )}
                        </td>
                        <td>
                          <Status status={node.status} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Panel>

          <Panel
            title="Instance"
            meta={`${instances.length} dilaporkan`}
            flush
          >
            {instances.length === 0 ? (
              <EmptyState
                title="Tidak ada instance dilaporkan"
                message="Node merespons, tetapi daftar instance kosong. Ini bisa berarti host belum memuat instance atau LXD API tidak mengembalikan daftarnya."
              />
            ) : (
              <div className="table-wrap">
                <table>
                  <caption className="sr-only">Instance LXD per node</caption>
                  <thead>
                    <tr>
                      <th scope="col">Instance</th>
                      <th scope="col">Node</th>
                      <th scope="col">Status</th>
                      <th scope="col">IP</th>
                    </tr>
                  </thead>
                  <tbody>
                    {instances.map((instance) => (
                      <tr key={`${instance.node}-${instance.name}`}>
                        <td>
                          <b>{instance.name}</b>
                        </td>
                        <td className="m">{instance.node}</td>
                        <td>
                          <Status status={instance.status} />
                        </td>
                        <td className="m">{instance.ip ?? "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Panel>

          <div className="note">
            <b>Kapasitas gabungan.</b> RAM terpakai{" "}
            {fmtGb(fleet.data.reduce((sum, node) => sum + node.ram_used, 0))} GB dari{" "}
            {fmtGb(fleet.data.reduce((sum, node) => sum + node.ram_total, 0))} GB (
            {pct(
              fleet.data.reduce((sum, node) => sum + node.ram_used, 0),
              fleet.data.reduce((sum, node) => sum + node.ram_total, 0),
            ).toFixed(0)}
            %). GPU{" "}
            {fmtGb(fleet.data.reduce((sum, node) => sum + node.gpu_used, 0))} GB dari{" "}
            {fmtGb(fleet.data.reduce((sum, node) => sum + node.gpu_total, 0))} GB.
          </div>
        </>
      )}
    </div>
  );
}
