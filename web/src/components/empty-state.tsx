export function EmptyState({
  title = "Tidak ada data",
  message,
  hint,
  tone = "muted",
}: {
  title?: string;
  message: string;
  hint?: string;
  tone?: "muted" | "error";
}) {
  return (
    <div
      className={tone === "error" ? "empty error" : "empty"}
      role={tone === "error" ? "alert" : "status"}
    >
      <div className="t">{title}</div>
      <p className="d">{message}</p>
      {hint ? <div className="hint">{hint}</div> : null}
    </div>
  );
}

export function ApiError({ message, hint }: { message: string; hint?: string }) {
  return (
    <EmptyState
      tone="error"
      title="Control API tidak tersedia"
      message={message}
      hint={hint ?? "Periksa API_BASE_URL dan status service `api` di jaringan omnitrix."}
    />
  );
}
