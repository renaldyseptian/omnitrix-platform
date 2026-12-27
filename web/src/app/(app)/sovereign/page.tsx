import type { Metadata } from "next";
import {
  apiGet,
  type ModelResidency,
  type SovereignPosture,
} from "@/lib/api";
import { PageHeader } from "@/components/page-header";
import { Panel } from "@/components/panel";
import { KpiStatus } from "@/components/kpi";
import { Status } from "@/components/pill";
import { ApiError, EmptyState } from "@/components/empty-state";

export const metadata: Metadata = { title: "Sovereign posture" };

export default async function SovereignPage() {
  const [posture, residency] = await Promise.all([
    apiGet<SovereignPosture>("/api/sovereign/posture"),
    apiGet<ModelResidency[]>("/api/sovereign/residency"),
  ]);

  return (
    <div className="page">
      <PageHeader
        title="Sovereign posture"
        lede="Status lima pilar kedaulatan data. Ini yang dinilai auditor, bukan klaim pemasaran."
      />

      {posture.ok ? (
        posture.data.pillars.length === 0 ? (
          <Panel>
            <EmptyState
              title="Posture belum dilaporkan"
              message="Control API tidak mengembalikan pilar. Periksa konfigurasi penilaian posture di API."
            />
          </Panel>
        ) : (
          <>
            <div className="kpis five">
              {posture.data.pillars.map((pillar) => (
                <KpiStatus key={pillar.key} label={pillar.label}>
                  <Status status={pillar.status} />
                </KpiStatus>
              ))}
            </div>

            <Panel title="Pilar & bukti" flush>
              <div className="table-wrap">
                <table>
                  <caption className="sr-only">Status lima pilar sovereign AI</caption>
                  <thead>
                    <tr>
                      <th scope="col">Pilar</th>
                      <th scope="col">Status</th>
                      <th scope="col">Bukti / kekurangan</th>
                    </tr>
                  </thead>
                  <tbody>
                    {posture.data.pillars.map((pillar) => (
                      <tr key={pillar.key}>
                        <td>
                          <b>{pillar.label}</b>
                          <div className="m" style={{ fontSize: 11 }}>
                            {pillar.key}
                          </div>
                        </td>
                        <td>
                          <Status status={pillar.status} />
                        </td>
                        <td className="m" style={{ color: "var(--text-muted)" }}>
                          {pillar.evidence}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Panel>
          </>
        )
      ) : (
        <Panel>
          <ApiError message={posture.error} />
        </Panel>
      )}

      <Panel
        title="Residency per model"
        meta={residency.ok ? `${residency.data.length} model` : undefined}
        flush
      >
        {residency.ok ? (
          residency.data.length === 0 ? (
            <EmptyState
              title="Belum ada model"
              message="Tidak ada model yang dilaporkan, jadi residency belum bisa dinilai."
            />
          ) : (
            <div className="table-wrap">
              <table>
                <caption className="sr-only">Lokasi eksekusi dan yurisdiksi per model</caption>
                <thead>
                  <tr>
                    <th scope="col">Model</th>
                    <th scope="col">Lokasi eksekusi</th>
                    <th scope="col">Yurisdiksi</th>
                    <th scope="col">Data keluar?</th>
                  </tr>
                </thead>
                <tbody>
                  {residency.data.map((row) => (
                    <tr key={row.model}>
                      <td className="m">{row.model}</td>
                      <td>{row.location}</td>
                      <td>{row.jurisdiction}</td>
                      <td>
                        {row.egress ? (
                          <span className="residency out">⚠ keluar</span>
                        ) : (
                          <span className="residency in">✓ tidak keluar</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        ) : (
          <ApiError message={residency.error} />
        )}
      </Panel>

      <div className="note">
        <b>Rekomendasi urutan.</b> 1) tandai residency per model di UI dan gateway · 2)
        audit append-only + ekspor · 3) retensi log &amp; enkripsi at-rest · 4) SSO/MFA · 5)
        organization (lisensi) atau pemetaan tenant berbasis team.
      </div>
    </div>
  );
}
