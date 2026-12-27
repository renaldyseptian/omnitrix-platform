"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

export function KeyActions({
  id,
  alias,
  status,
}: {
  id: string;
  alias: string;
  status: "active" | "blocked" | "expired";
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function send(method: "POST" | "DELETE", path: string) {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(path, { method });
      if (!res.ok) {
        const body: unknown = await res.json().catch(() => null);
        const message =
          body && typeof body === "object" && "message" in body
            ? String((body as { message: unknown }).message)
            : `Aksi gagal (${res.status}).`;
        setError(message);
        return;
      }
      router.refresh();
    } catch {
      setError("Tidak dapat menghubungi control API.");
    } finally {
      setBusy(false);
    }
  }

  function block() {
    if (!window.confirm(`Blokir key "${alias}"? Request dengan key ini akan ditolak.`)) return;
    void send("POST", `/api/keys/${encodeURIComponent(id)}/block`);
  }

  function remove() {
    if (!window.confirm(`Hapus key "${alias}"? Tindakan ini tidak bisa dibatalkan.`)) return;
    void send("DELETE", `/api/keys/${encodeURIComponent(id)}`);
  }

  return (
    <span style={{ display: "inline-flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
      <button
        type="button"
        className="btn sm"
        onClick={block}
        disabled={busy || status !== "active"}
        aria-label={`Blokir key ${alias}`}
      >
        Blokir
      </button>
      <button
        type="button"
        className="btn sm danger"
        onClick={remove}
        disabled={busy}
        aria-label={`Hapus key ${alias}`}
      >
        Hapus
      </button>
      {error ? (
        <span className="mono" style={{ color: "var(--crit)", fontSize: 11 }} role="alert">
          {error}
        </span>
      ) : null}
    </span>
  );
}
