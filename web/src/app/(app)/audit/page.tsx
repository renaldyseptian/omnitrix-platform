import type { Metadata } from "next";
import { apiGet, type AuditEvent } from "@/lib/api";
import { fmtDateTime } from "@/lib/format";
import { PageHeader } from "@/components/page-header";
import { Panel } from "@/components/panel";
import { Status } from "@/components/pill";
import { ApiError, EmptyState } from "@/components/empty-state";

export const metadata: Metadata = { title: "Audit log" };

export default async function AuditPage() {
  const audit = await apiGet<AuditEvent[]>("/api/audit?limit=50");

  return (
    <div className="page">
      <PageHeader
        title="Audit log"
        lede={
          <>
            Sumber <span className="mono">GET /api/audit</span>. Untuk klaim sovereign, log
            ini harus dikirim ke penyimpanan append-only di luar database utama.
          </>
        }
      >
        <a className="btn" href="/api/audit/export" download>
          Ekspor JSONL
        </a>
      </PageHeader>

      <Panel
        title="Peristiwa"
        meta={audit.ok ? `${audit.data.length} terbaru` : undefined}
        flush
      >
        {audit.ok ? (
          audit.data.length === 0 ? (
            <EmptyState
              title="Belum ada peristiwa"
              message="Log audit kosong. Perubahan admin di gateway akan muncul di sini."
            />
          ) : (
            <div className="table-wrap">
              <table>
                <caption className="sr-only">Peristiwa audit terbaru</caption>
                <thead>
                  <tr>
                    <th scope="col">Waktu</th>
                    <th scope="col">Aktor</th>
                    <th scope="col">Aksi</th>
                    <th scope="col">Objek</th>
                    <th scope="col">Hasil</th>
                    <th scope="col">IP</th>
                  </tr>
                </thead>
                <tbody>
                  {audit.data.map((event) => (
                    <tr key={event.id}>
                      <td className="m">{fmtDateTime(event.at)}</td>
                      <td className="m">{event.actor}</td>
                      <td>
                        <span className="tag">{event.action}</span>
                      </td>
                      <td
                        className="m"
                        title={event.detail ? JSON.stringify(event.detail) : undefined}
                      >
                        {event.object}
                      </td>
                      <td>
                        <Status
                          status={event.result}
                          word={event.result === "ok" ? "ok" : "gagal"}
                        />
                      </td>
                      <td className="m">{event.ip}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        ) : (
          <ApiError message={audit.error} />
        )}
      </Panel>

      <div className="note warn">
        <b>Kesiapan audit.</b> Saat ini log tersimpan di PostgreSQL yang sama dengan data
        operasional. Kalau database itu dihapus atau diubah, jejaknya ikut hilang — sehingga
        belum memenuhi &ldquo;tamper-resistant&rdquo;. Perlu pengiriman ke WORM storage atau
        bucket dengan object-lock. Tombol ekspor mengambil{" "}
        <span className="mono">GET /api/audit/export</span> apa adanya.
      </div>
    </div>
  );
}
