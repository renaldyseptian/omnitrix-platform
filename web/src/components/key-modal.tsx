"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import type { KeyRow, Model, Team } from "@/lib/api";
import { Modal } from "./modal";

type Created = { key: string; row: KeyRow };

export function KeyModal({
  models,
  teams,
  modelsUnavailable,
}: {
  models: Model[];
  teams: Team[];
  modelsUnavailable: boolean;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [alias, setAlias] = useState("");
  const [teamId, setTeamId] = useState("");
  const [selected, setSelected] = useState<string[]>(() => models.map((m) => m.name));
  const [budget, setBudget] = useState("25");
  const [budgetDuration, setBudgetDuration] = useState("30d");
  const [rpm, setRpm] = useState("60");
  const [duration, setDuration] = useState("30d");

  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<Created | null>(null);
  const [copied, setCopied] = useState(false);

  function start() {
    setOpen(true);
    setCreated(null);
    setError(null);
    setCopied(false);
    setAlias("");
    setSelected(models.map((m) => m.name));
  }

  function close() {
    setOpen(false);
    if (created) router.refresh();
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true);
    setError(null);
    try {
      const res = await fetch("/api/keys", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          alias: alias.trim(),
          team_id: teamId || undefined,
          models: selected,
          budget: budget ? Number(budget) : undefined,
          budget_duration: budgetDuration,
          rpm: rpm ? Number(rpm) : undefined,
          duration: duration === "never" ? undefined : duration,
        }),
      });
      const body: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        const message =
          body && typeof body === "object" && "message" in body
            ? String((body as { message: unknown }).message)
            : `Key ditolak (${res.status}).`;
        setError(message);
        return;
      }
      setCreated(body as Created);
    } catch {
      setError("Tidak dapat menghubungi control API.");
    } finally {
      setPending(false);
    }
  }

  async function copy() {
    if (!created) return;
    try {
      await navigator.clipboard.writeText(created.key);
      setCopied(true);
    } catch {
      setCopied(false);
      setError("Clipboard tidak tersedia — salin nilai key secara manual.");
    }
  }

  return (
    <>
      <button type="button" className="btn primary" onClick={start}>
        + Buat key
      </button>

      <Modal
        open={open}
        title={created ? "Key dibuat" : "Buat virtual key"}
        onClose={close}
        footer={
          created ? (
            <button type="button" className="btn primary" onClick={close}>
              Selesai
            </button>
          ) : (
            <>
              <button type="button" className="btn" onClick={close} disabled={pending}>
                Batal
              </button>
              <button
                type="submit"
                form="key-form"
                className="btn primary"
                disabled={pending || !alias.trim()}
              >
                {pending ? "Membuat…" : "Buat key"}
              </button>
            </>
          )
        }
      >
        {created ? (
          <>
            <div className="note warn" style={{ marginBottom: 14 }}>
              <b>Simpan sekarang.</b> Nilai penuh hanya ditampilkan sekali. Setelah dialog
              ditutup, gateway hanya menyimpan hash.
            </div>
            <div className="mono-box">
              <code>{created.key}</code>
              <button type="button" className="btn sm" onClick={copy}>
                {copied ? "Disalin" : "Salin"}
              </button>
            </div>
            <div className="axis" style={{ marginTop: 8 }}>
              <span>alias {created.row.alias}</span>
              <span>{created.row.status}</span>
            </div>
          </>
        ) : (
          <form id="key-form" onSubmit={submit}>
            {error ? (
              <div className="note warn" style={{ marginBottom: 14 }} role="alert">
                <b>Gagal membuat key.</b> {error}
              </div>
            ) : null}

            <div className="f">
              <label htmlFor="key-alias">Alias</label>
              <input
                id="key-alias"
                value={alias}
                onChange={(event) => setAlias(event.target.value)}
                placeholder="app-produksi"
                required
              />
              <div className="hint">Nama yang muncul di log spend.</div>
            </div>

            <div className="f">
              <label htmlFor="key-team">Team</label>
              <select
                id="key-team"
                value={teamId}
                onChange={(event) => setTeamId(event.target.value)}
              >
                <option value="">— tanpa team</option>
                {teams.map((team) => (
                  <option key={team.id} value={team.id}>
                    {team.name}
                  </option>
                ))}
              </select>
            </div>

            <div className="f">
              <label htmlFor="key-models">Model yang diizinkan</label>
              <select
                id="key-models"
                multiple
                size={Math.min(5, Math.max(2, models.length))}
                value={selected}
                onChange={(event) =>
                  setSelected(
                    Array.from(event.target.selectedOptions, (option) => option.value),
                  )
                }
              >
                {models.map((model) => (
                  <option key={model.id} value={model.name}>
                    {model.name} {model.residency === "external" ? "(keluar)" : ""}
                  </option>
                ))}
              </select>
              <div className="hint">
                {modelsUnavailable
                  ? "Daftar model tidak tersedia — key akan dibuat tanpa batasan model."
                  : `${selected.length} dari ${models.length} model dipilih.`}
              </div>
            </div>

            <div className="grid2">
              <div className="f">
                <label htmlFor="key-budget">Budget (USD)</label>
                <input
                  id="key-budget"
                  value={budget}
                  onChange={(event) => setBudget(event.target.value)}
                  inputMode="decimal"
                />
              </div>
              <div className="f">
                <label htmlFor="key-budget-duration">Periode budget</label>
                <select
                  id="key-budget-duration"
                  value={budgetDuration}
                  onChange={(event) => setBudgetDuration(event.target.value)}
                >
                  <option value="30d">30d</option>
                  <option value="7d">7d</option>
                  <option value="1mo">1mo</option>
                </select>
              </div>
            </div>

            <div className="grid2">
              <div className="f">
                <label htmlFor="key-rpm">RPM limit</label>
                <input
                  id="key-rpm"
                  value={rpm}
                  onChange={(event) => setRpm(event.target.value)}
                  inputMode="numeric"
                />
              </div>
              <div className="f">
                <label htmlFor="key-duration">Masa berlaku</label>
                <select
                  id="key-duration"
                  value={duration}
                  onChange={(event) => setDuration(event.target.value)}
                >
                  <option value="7d">7d</option>
                  <option value="30d">30d</option>
                  <option value="90d">90d</option>
                  <option value="never">tanpa batas</option>
                </select>
              </div>
            </div>

            <div className="note">
              Key hanya ditampilkan <b>sekali</b> setelah dibuat. Simpan sebelum menutup
              dialog.
            </div>

            {selected.some(
              (name) => models.find((model) => model.name === name)?.residency === "external",
            ) ? (
              <div className="note warn" style={{ marginTop: 12 }}>
                <b>Termasuk model eksternal.</b> Key ini akan mengizinkan request ke model
                yang mengeksekusi data di luar premises.
              </div>
            ) : null}
          </form>
        )}
      </Modal>
    </>
  );
}
