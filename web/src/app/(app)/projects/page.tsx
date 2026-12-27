import type { Metadata } from "next";
import { apiGet, type Team } from "@/lib/api";
import { fmtDate, fmtUsd } from "@/lib/format";
import { PageHeader } from "@/components/page-header";
import { Panel } from "@/components/panel";
import { Pill } from "@/components/pill";
import { ApiError, EmptyState } from "@/components/empty-state";

export const metadata: Metadata = { title: "Projects" };

const PROJECTS = [
  {
    name: "Omnitrix",
    host: "node1 · 192.168.1.10",
    instances: 1,
    usage: "Dashboard VM",
    tag: ".25",
  },
  {
    name: "default",
    host: "semua node",
    instances: 5,
    usage: "llm-node2/3/4, litellm-vm, tf-fs01",
    tag: null,
  },
];

export default async function ProjectsPage() {
  const teams = await apiGet<Team[]>("/api/teams");

  return (
    <div className="page">
      <PageHeader
        title="Projects"
        lede="Project LXD memisahkan control plane dari workload inference; tenant dipetakan lewat team LiteLLM."
      />

      <Panel
        title="Project LXD"
        meta="katalog konfigurasi"
        actions={<Pill tone="neutral">{PROJECTS.length} project</Pill>}
        flush
      >
        <div className="table-wrap">
          <table>
            <caption className="sr-only">Project LXD dan peruntukannya</caption>
            <thead>
              <tr>
                <th scope="col">Project</th>
                <th scope="col">Host</th>
                <th scope="col" className="r">
                  Instance
                </th>
                <th scope="col">Dipakai untuk</th>
              </tr>
            </thead>
            <tbody>
              {PROJECTS.map((project) => (
                <tr key={project.name}>
                  <td>
                    <b>{project.name}</b>
                  </td>
                  <td className="m">{project.host}</td>
                  <td className="r">{project.instances}</td>
                  <td>
                    {project.usage}{" "}
                    {project.tag ? <span className="tag">{project.tag}</span> : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>

      <Panel
        title="Organisasi & tenant"
        actions={<Pill tone="ent">Enterprise</Pill>}
        flush
      >
        <div className="panel-body" style={{ paddingBottom: 0 }}>
          <div className="note warn">
            <b>Terkunci di gateway ini.</b>{" "}
            <span className="mono">/organization/list</span> dan{" "}
            <span className="mono">/organization/new</span> balas <b>403</b>;{" "}
            <span className="mono">/global/spend/report</span> balas <b>400</b>{" "}
            &ldquo;You must be a LiteLLM Enterprise user&rdquo;. Tenant saat ini dipetakan
            lewat <span className="mono">team</span>, yang berfungsi penuh tanpa lisensi.
          </div>
        </div>

        {teams.ok ? (
          teams.data.length === 0 ? (
            <EmptyState
              title="Belum ada team"
              message="Tidak ada team yang dilaporkan. Buat team di gateway untuk memetakan tenant."
            />
          ) : (
            <div className="table-wrap" style={{ marginTop: 12 }}>
              <table>
                <caption className="sr-only">Tenant yang dipetakan dari team LiteLLM</caption>
                <thead>
                  <tr>
                    <th scope="col">Tenant</th>
                    <th scope="col">Mekanisme</th>
                    <th scope="col" className="r">
                      Budget
                    </th>
                    <th scope="col">Dibuat</th>
                    <th scope="col">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {teams.data.map((team) => (
                    <tr key={team.id}>
                      <td>
                        <b>{team.name}</b>
                      </td>
                      <td className="m">team</td>
                      <td className="r">
                        {typeof team.budget_usd === "number"
                          ? `${fmtUsd(team.budget_usd, 0)}/bln`
                          : "—"}
                      </td>
                      <td className="m">{fmtDate(team.created_at)}</td>
                      <td>
                        <Pill tone="ok" dot>
                          aktif
                        </Pill>
                      </td>
                    </tr>
                  ))}
                  <tr>
                    <td>
                      <b>organization</b>
                    </td>
                    <td className="m">—</td>
                    <td className="r">—</td>
                    <td className="m">—</td>
                    <td>
                      <Pill tone="ent">butuh lisensi</Pill>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          )
        ) : (
          <ApiError message={teams.error} />
        )}
      </Panel>

      <div className="note">
        <b>Status data.</b> Tabel project LXD adalah katalog statis (belum ada endpoint
        project di kontrak API); tabel tenant di atas dibaca langsung dari{" "}
        <span className="mono">GET /api/teams</span>.
      </div>
    </div>
  );
}
