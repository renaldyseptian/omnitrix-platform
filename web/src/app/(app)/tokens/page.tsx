import type { Metadata } from "next";
import Link from "next/link";
import {
  apiGet,
  type KeySpend,
  type ModelSpend,
  type SpendRow,
  type SpendSummary,
  type Timeseries,
} from "@/lib/api";
import { fmtCompact, fmtInt, fmtLatency, fmtUsd, fmtTime } from "@/lib/format";
import { PageHeader } from "@/components/page-header";
import { Kpi } from "@/components/kpi";
import { Panel } from "@/components/panel";
import { ApiError, EmptyState } from "@/components/empty-state";
import { SpendTable } from "@/components/spend-table";
import { TokenChart } from "@/components/token-chart";

export const metadata: Metadata = { title: "Token traffic" };

const RANGES = [
  { key: "1h", label: "1 jam" },
  { key: "24h", label: "24 jam" },
  { key: "7d", label: "7 hari" },
] as const;

type RangeKey = (typeof RANGES)[number]["key"];

function normalizeRange(value: string | undefined): RangeKey {
  return value === "1h" || value === "7d" ? value : "24h";
}

export default async function TokensPage({
  searchParams,
}: {
  searchParams: Promise<{ range?: string }>;
}) {
  const params = await searchParams;
  const range = normalizeRange(params.range);
  const bucket = range === "7d" ? "1h" : "5m";

  const [summary, timeseries, byModel, byKey, requests] = await Promise.all([
    apiGet<SpendSummary>(`/api/tokens/summary?range=${range}`),
    apiGet<Timeseries>(`/api/tokens/timeseries?range=${range}&bucket=${bucket}`),
    apiGet<ModelSpend[]>(`/api/tokens/by-model?range=${range}`),
    apiGet<KeySpend[]>(`/api/tokens/by-key?range=${range}`),
    apiGet<SpendRow[]>("/api/tokens/requests?limit=20"),
  ]);

  return (
    <div className="page">
      <PageHeader
        title="Token traffic"
        lede={
          <>
            Sumber <span className="mono">GET /spend/logs</span> dari LiteLLM — per request,
            bukan agregat. Diperbarui setiap halaman dimuat.
          </>
        }
      >
        <div className="range-tabs" role="group" aria-label="Rentang waktu">
          {RANGES.map((item) => (
            <Link
              key={item.key}
              href={`/tokens?range=${item.key}`}
              aria-current={range === item.key ? "true" : undefined}
            >
              {item.label}
            </Link>
          ))}
        </div>
      </PageHeader>

      {summary.ok ? (
        <div className="kpis">
          <Kpi
            label="Request"
            value={fmtInt(summary.data.requests)}
            sub={
              summary.data.latency_p50 !== undefined
                ? `p50 ${Math.round(summary.data.latency_p50)} ms`
                : "rentang terpilih"
            }
          />
          <Kpi
            label="Token masuk"
            value={fmtCompact(summary.data.tokens_in)}
            sub="prompt tokens"
          />
          <Kpi
            label="Token keluar"
            value={fmtCompact(summary.data.tokens_out)}
            sub="completion tokens"
          />
          <Kpi
            label="Spend"
            value={fmtUsd(summary.data.spend, summary.data.spend < 0.01 ? 4 : 2)}
            sub={
              summary.data.latency_p95 !== undefined
                ? `p95 ${Math.round(summary.data.latency_p95)} ms`
                : "dari field spend LiteLLM"
            }
          />
        </div>
      ) : (
        <Panel>
          <ApiError message={summary.error} />
        </Panel>
      )}

      <Panel
        title="Token per menit"
        meta={`bucket ${bucket}`}
        actions={
          <span className="pill neutral">
            {range === "7d" ? "7 hari" : range === "1h" ? "1 jam" : "24 jam"}
          </span>
        }
      >
        {timeseries.ok ? (
          <TokenChart
            points={timeseries.data.points}
            rangeLabel={range === "7d" ? "7 hari" : range === "1h" ? "1 jam" : "24 jam"}
          />
        ) : (
          <ApiError message={timeseries.error} />
        )}
      </Panel>

      <div className="grid2" style={{ gap: 16 }}>
        <Panel title="Per model" flush>
          <SpendTable
            head="Model"
            rows={
              byModel.ok
                ? byModel.data.map((row) => ({
                    label: row.model,
                    requests: row.requests,
                    tokens: row.tokens,
                    spend: row.spend,
                  }))
                : []
            }
            error={byModel.ok ? null : byModel.error}
            empty="Belum ada spend per model pada rentang ini."
          />
        </Panel>

        <Panel title="Per key" flush>
          <SpendTable
            head="Key alias"
            rows={
              byKey.ok
                ? byKey.data.map((row) => ({
                    label: row.key_alias,
                    requests: row.requests,
                    tokens: row.tokens,
                    spend: row.spend,
                  }))
                : []
            }
            error={byKey.ok ? null : byKey.error}
            empty="Belum ada spend per key pada rentang ini."
          />
        </Panel>
      </div>

      <Panel title="Request terbaru" meta="20 terakhir" flush>
        {requests.ok ? (
          requests.data.length === 0 ? (
            <EmptyState
              title="Belum ada request"
              message="LiteLLM belum mencatat request pada rentang ini."
            />
          ) : (
            <div className="table-wrap">
              <table>
                <caption className="sr-only">Dua puluh request terakhir</caption>
                <thead>
                  <tr>
                    <th scope="col">Waktu</th>
                    <th scope="col">Request ID</th>
                    <th scope="col">Model</th>
                    <th scope="col">Key</th>
                    <th scope="col" className="r">
                      Prompt
                    </th>
                    <th scope="col" className="r">
                      Completion
                    </th>
                    <th scope="col" className="r">
                      Cache
                    </th>
                    <th scope="col" className="r">
                      Reasoning
                    </th>
                    <th scope="col" className="r">
                      Latensi
                    </th>
                    <th scope="col" className="r">
                      Spend
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {requests.data.map((row) => (
                    <tr key={row.request_id}>
                      <td className="m">{fmtTime(row.at)}</td>
                      <td className="m" title={row.request_id}>
                        {row.request_id.length > 22
                          ? `${row.request_id.slice(0, 22)}…`
                          : row.request_id}
                      </td>
                      <td className="m">{row.model}</td>
                      <td className="m">{row.key_alias}</td>
                      <td className="r">{fmtInt(row.prompt_tokens)}</td>
                      <td className="r">{fmtInt(row.completion_tokens)}</td>
                      <td className="r">
                        {typeof row.cached_tokens === "number"
                          ? fmtInt(row.cached_tokens)
                          : "n/a"}
                      </td>
                      <td className="r">
                        {typeof row.reasoning_tokens === "number"
                          ? fmtInt(row.reasoning_tokens)
                          : "n/a"}
                      </td>
                      <td className="r">{fmtLatency(row.latency_ms)}</td>
                      <td className="r">{fmtUsd(row.spend, row.spend < 0.01 ? 4 : 2)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        ) : (
          <ApiError message={requests.error} />
        )}
      </Panel>

      <div className="note">
        <b>Catatan metering.</b> Token cache dan reasoning tidak selalu dilaporkan upstream.
        Bila kosong, UI menampilkan <span className="mono">n/a</span> — tidak diisi tebakan.
        Reasoning adalah subset output, jadi tidak dijumlahkan dua kali.
      </div>
    </div>
  );
}

