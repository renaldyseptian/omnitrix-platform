import type { TimeseriesPoint } from "@/lib/api";
import { fmtDateTime } from "@/lib/format";
import { TimeSeries, ChartLegend, type ChartSeries } from "./chart";
import { EmptyState } from "./empty-state";

/** Token-per-bucket chart: prompt vs completion, aggregated across models. */
export function TokenChart({
  points,
  rangeLabel,
}: {
  points: TimeseriesPoint[];
  rangeLabel: string;
}) {
  const buckets = new Map<string, { input: number; output: number }>();
  for (const point of points) {
    const current = buckets.get(point.t) ?? { input: 0, output: 0 };
    current.input += point.tokens_in;
    current.output += point.tokens_out;
    buckets.set(point.t, current);
  }
  const ordered = [...buckets.entries()].sort((a, b) => a[0].localeCompare(b[0]));

  if (ordered.length === 0) {
    return (
      <EmptyState
        title="Belum ada trafik"
        message="Tidak ada titik time-series pada rentang ini. LiteLLM mungkin belum menerima request."
      />
    );
  }

  const series: ChartSeries[] = [
    {
      label: "Prompt tokens",
      color: "var(--accent)",
      values: ordered.map(([, value]) => value.input),
    },
    {
      label: "Completion tokens",
      color: "var(--ok)",
      values: ordered.map(([, value]) => value.output),
    },
  ];

  return (
    <>
      <div className="chartbed" style={{ height: 150 }}>
        <TimeSeries series={series} height={150} label={`Token per bucket, ${rangeLabel}`} />
      </div>
      <div className="axis">
        <span>{fmtDateTime(ordered[0]?.[0])}</span>
        <span>sekarang</span>
      </div>
      <ChartLegend series={series} />
    </>
  );
}
