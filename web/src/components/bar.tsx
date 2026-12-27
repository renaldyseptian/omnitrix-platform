import { barTone, pct } from "@/lib/format";

/**
 * A 6px capacity bar. The label and numeric value live next to it in text, so
 * the bar itself is decorative for assistive tech.
 */
export function Bar({
  used,
  total,
  percent,
  tone,
}: {
  used?: number;
  total?: number;
  percent?: number;
  tone?: "" | "warn" | "crit";
}) {
  const value = percent ?? pct(used ?? 0, total ?? 0);
  const cls = tone ?? barTone(value);
  return (
    <div className="bar" role="presentation">
      <i className={cls} style={{ width: `${Math.min(100, Math.max(0, value))}%` }} />
    </div>
  );
}
