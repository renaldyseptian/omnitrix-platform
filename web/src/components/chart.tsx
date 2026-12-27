export type ChartSeries = {
  label: string;
  color: string;
  values: number[];
};

const WIDTH = 600;

function buildPoints(values: number[], max: number, height: number): string {
  if (values.length === 0) return "";
  const span = Math.max(values.length - 1, 1);
  return values
    .map((value, index) => {
      const x = (index / span) * WIDTH;
      const y = height - (value / max) * (height - 10) - 5;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
}

function gridLines(height: number) {
  return [0.25, 0.5, 0.75].map((fraction) => (
    <line
      key={fraction}
      x1={0}
      y1={height * fraction}
      x2={WIDTH}
      y2={height * fraction}
      stroke="var(--border)"
      vectorEffect="non-scaling-stroke"
    />
  ));
}

/** Multi-series line chart, hand-rolled (no chart library). */
export function TimeSeries({
  series,
  height = 150,
  label,
}: {
  series: ChartSeries[];
  height?: number;
  label: string;
}) {
  const values = series.flatMap((s) => s.values);
  if (values.length === 0) return null;
  const max = Math.max(1, ...values);

  return (
    <svg
      viewBox={`0 0 ${WIDTH} ${height}`}
      preserveAspectRatio="none"
      role="img"
      aria-label={label}
      style={{ height, width: "100%", display: "block" }}
    >
      {gridLines(height)}
      {series.map((s) => (
        <polyline
          key={s.label}
          points={buildPoints(s.values, max, height)}
          fill="none"
          stroke={s.color}
          strokeWidth={1.5}
          vectorEffect="non-scaling-stroke"
          strokeLinejoin="round"
        />
      ))}
    </svg>
  );
}

/** Tiny inline trend line used inside node/monitor cards. */
export function Sparkline({
  values,
  color = "var(--accent)",
  height = 38,
  label,
}: {
  values: number[];
  color?: string;
  height?: number;
  label?: string;
}) {
  if (values.length === 0) return null;
  const max = Math.max(1, ...values);
  return (
    <svg
      className="spark"
      viewBox={`0 0 ${WIDTH} ${height}`}
      preserveAspectRatio="none"
      style={{ height }}
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      <polyline
        points={buildPoints(values, max, height)}
        fill="none"
        stroke={color}
        strokeWidth={1.5}
        vectorEffect="non-scaling-stroke"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function ChartLegend({ series }: { series: ChartSeries[] }) {
  return (
    <div className="legend">
      {series.map((s) => (
        <span key={s.label}>
          <i style={{ background: s.color }} aria-hidden="true" />
          {s.label}
        </span>
      ))}
    </div>
  );
}
