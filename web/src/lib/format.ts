/** Shared number/date formatting. Indonesian locale, Asia/Jakarta timezone. */

const TZ = "Asia/Jakarta";

export function fmtInt(value: number): string {
  return new Intl.NumberFormat("id-ID").format(Math.round(value));
}

export function fmtCompact(value: number): string {
  if (!Number.isFinite(value)) return "—";
  const abs = Math.abs(value);
  if (abs >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (abs >= 10_000) return `${(value / 1_000).toFixed(1)}K`;
  return fmtInt(value);
}

export function fmtUsd(value: number, digits = 2): string {
  if (!Number.isFinite(value)) return "—";
  return `$${value.toFixed(digits)}`;
}

export function fmtLatency(ms: number): string {
  if (!Number.isFinite(ms)) return "n/a";
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${Math.round(ms)} ms`;
}

export function fmtGb(value: number): string {
  if (!Number.isFinite(value)) return "—";
  return value.toFixed(1);
}

export function pct(used: number, total: number): number {
  if (!total) return 0;
  return Math.min(100, Math.max(0, (used / total) * 100));
}

export function barTone(percent: number): "" | "warn" | "crit" {
  if (percent > 90) return "crit";
  if (percent > 75) return "warn";
  return "";
}

function toDate(iso: string | null | undefined): Date | null {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function fmtDateTime(iso: string | null | undefined): string {
  const d = toDate(iso);
  if (!d) return "—";
  return new Intl.DateTimeFormat("id-ID", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: TZ,
  })
    .format(d)
    .replace(".", ":");
}

export function fmtTime(iso: string | null | undefined): string {
  const d = toDate(iso);
  if (!d) return "—";
  return new Intl.DateTimeFormat("id-ID", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
    timeZone: TZ,
  }).format(d);
}

export function fmtDate(iso: string | null | undefined): string {
  const d = toDate(iso);
  if (!d) return "—";
  return new Intl.DateTimeFormat("id-ID", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    timeZone: TZ,
  }).format(d);
}

export function fmtRelative(iso: string | null | undefined): string {
  const d = toDate(iso);
  if (!d) return "—";
  const seconds = Math.round((Date.now() - d.getTime()) / 1000);
  if (seconds < 60) return `${Math.max(0, seconds)} dtk lalu`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} mnt lalu`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} jam lalu`;
  const days = Math.round(hours / 24);
  return `${days} hari lalu`;
}

export function initials(value: string): string {
  const clean = value.trim();
  if (!clean) return "?";
  const local = clean.includes("@") ? (clean.split("@")[0] ?? clean) : clean;
  const parts = local.split(/[.\s_-]+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0]?.[0] ?? ""}${parts[1]?.[0] ?? ""}`.toUpperCase();
  }
  return local.slice(0, 2).toUpperCase();
}

