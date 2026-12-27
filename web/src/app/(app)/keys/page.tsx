import type { Metadata } from "next";
import { apiGet, type KeyRow, type Model, type Team } from "@/lib/api";
import { fmtDate, fmtUsd } from "@/lib/format";
import { PageHeader } from "@/components/page-header";
import { Panel } from "@/components/panel";
import { Pill, Status } from "@/components/pill";
import { ApiError, EmptyState } from "@/components/empty-state";
import { KeyModal } from "@/components/key-modal";
import { KeyActions } from "@/components/key-actions";

export const metadata: Metadata = { title: "API keys" };

export default async function KeysPage() {
  const [keys, models, teams] = await Promise.all([
    apiGet<KeyRow[]>("/api/keys"),
    apiGet<Model[]>("/api/models"),
    apiGet<Team[]>("/api/teams"),
  ]);

  return (
    <div className="page">
      <PageHeader
        title="API keys"
        lede={
          <>
            Virtual key LiteLLM — <span className="mono">POST /key/generate</span>. Nilai
            penuh hanya ditampilkan sekali saat dibuat.
          </>
        }
      >
        <KeyModal
          models={models.ok ? models.data : []}
          teams={teams.ok ? teams.data : []}
          modelsUnavailable={!models.ok}
        />
      </PageHeader>

      <Panel
        title="Key aktif"
        meta={keys.ok ? `${keys.data.length} key` : undefined}
        actions={
          keys.ok ? <Pill tone="neutral">{keys.data.length} key</Pill> : undefined
        }
        flush
      >
        {keys.ok ? (
          keys.data.length === 0 ? (
            <EmptyState
              title="Belum ada key"
              message="Belum ada virtual key yang terdaftar di gateway. Buat key baru untuk memberi akses ke model."
            />
          ) : (
            <div className="table-wrap">
              <table>
                <caption className="sr-only">Virtual key LiteLLM</caption>
                <thead>
                  <tr>
                    <th scope="col">Alias</th>
                    <th scope="col">Key</th>
                    <th scope="col">Model</th>
                    <th scope="col" className="r">
                      Budget
                    </th>
                    <th scope="col" className="r">
                      Terpakai
                    </th>
                    <th scope="col" className="r">
                      RPM
                    </th>
                    <th scope="col">Berlaku</th>
                    <th scope="col">Status</th>
                    <th scope="col">
                      <span className="sr-only">Aksi</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {keys.data.map((key) => {
                    const usedPct = key.budget ? (key.spend / key.budget) * 100 : null;
                    return (
                      <tr key={key.id}>
                        <td>
                          <b>{key.alias}</b>
                        </td>
                        <td className="m">sk-…{key.key_suffix}</td>
                        <td className="m" style={{ fontSize: 11 }}>
                          {key.models.length > 0 ? key.models.join(" · ") : "semua"}
                        </td>
                        <td className="r">
                          {key.budget === null ? "—" : fmtUsd(key.budget, 0)}
                        </td>
                        <td className="r">
                          {fmtUsd(key.spend, 2)}
                          {usedPct !== null ? (
                            <span style={{ color: "var(--text-dim)" }}>
                              {" "}
                              ({usedPct.toFixed(0)}%)
                            </span>
                          ) : null}
                        </td>
                        <td className="r">{key.rpm ?? "—"}</td>
                        <td className="m">
                          {key.expires_at ? fmtDate(key.expires_at) : "tanpa batas"}
                        </td>
                        <td>
                          <Status status={key.status} />
                        </td>
                        <td className="r">
                          <KeyActions id={key.id} alias={key.alias} status={key.status} />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )
        ) : (
          <ApiError message={keys.error} />
        )}
      </Panel>

      <div className="note">
        <b>Nilai key hanya sekali.</b> LiteLLM mengembalikan nilai penuh hanya pada respons{" "}
        <span className="mono">/key/generate</span>. Setelah dialog ditutup, UI hanya bisa
        menampilkan suffix — bukan nilai rahasianya.
      </div>
    </div>
  );
}
