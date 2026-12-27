import type { ReactNode } from "react";

export type Tone = "ok" | "warn" | "crit" | "neutral" | "ent";

const DOT_CLASS: Record<Tone, string> = {
  ok: "dot ok",
  warn: "dot warn",
  crit: "dot crit",
  neutral: "dot neutral",
  ent: "dot neutral",
};

/** Status pill: the word always accompanies the dot, never colour alone. */
export function Pill({
  tone = "neutral",
  dot = false,
  children,
}: {
  tone?: Tone;
  dot?: boolean;
  children: ReactNode;
}) {
  return (
    <span className={`pill ${tone}`}>
      {dot ? <span className={DOT_CLASS[tone]} aria-hidden="true" /> : null}
      {children}
    </span>
  );
}

const STATUS_TONE: Record<string, Tone> = {
  ok: "ok",
  healthy: "ok",
  active: "ok",
  met: "ok",
  warn: "warn",
  degraded: "warn",
  partial: "warn",
  crit: "crit",
  fail: "crit",
  failed: "crit",
  missing: "crit",
  offline: "neutral",
  blocked: "neutral",
  expired: "neutral",
 };

const STATUS_WORD: Record<string, string> = {
  ok: "online",
  healthy: "sehat",
  active: "aktif",
  met: "terpenuhi",
  warn: "terganggu",
  degraded: "terdegradasi",
  partial: "sebagian",
  crit: "kritis",
  fail: "gagal",
  failed: "gagal",
  missing: "belum",
  offline: "offline",
  blocked: "diblokir",
  expired: "kedaluwarsa",
};

export function statusTone(status: string): Tone {
  return STATUS_TONE[status.toLowerCase()] ?? "neutral";
}

export function statusWord(status: string): string {
  return STATUS_WORD[status.toLowerCase()] ?? status;
}

export function Status({ status, word }: { status: string; word?: string }) {
  const tone = statusTone(status);
  return (
    <Pill tone={tone} dot>
      {word ?? statusWord(status)}
    </Pill>
  );
}
