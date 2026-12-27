import type { ReactNode } from "react";

export function Kpi({
  label,
  value,
  unit,
  sub,
  tone,
}: {
  label: string;
  value: ReactNode;
  unit?: string;
  sub?: ReactNode;
  tone?: "up" | "down";
}) {
  return (
    <div className="kpi">
      <div className="k">{label}</div>
      <div className="v">
        {value}
        {unit ? <small>{unit}</small> : null}
      </div>
      {sub ? <div className={tone ? `sub ${tone}` : "sub"}>{sub}</div> : null}
    </div>
  );
}

/** KPI tile whose value is a status pill (sovereign posture). */
export function KpiStatus({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <div className="kpi">
      <div className="k">{label}</div>
      <div className="v sm">{children}</div>
    </div>
  );
}
