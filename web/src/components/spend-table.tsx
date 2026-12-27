import { fmtCompact, fmtInt, fmtUsd } from "@/lib/format";
import { ApiError, EmptyState } from "./empty-state";

export type SpendTableRow = {
  label: string;
  requests: number;
  tokens: number;
  spend: number;
};

/** Dense per-model / per-key spend table shared by the token traffic screen. */
export function SpendTable({
  head,
  rows,
  error,
  empty,
}: {
  head: string;
  rows: SpendTableRow[];
  error: string | null;
  empty: string;
}) {
  if (error) return <ApiError message={error} />;
  if (rows.length === 0) {
    return <EmptyState title="Tidak ada data" message={empty} />;
  }

  return (
    <div className="table-wrap">
      <table>
        <caption className="sr-only">Spend per {head.toLowerCase()}</caption>
        <thead>
          <tr>
            <th scope="col">{head}</th>
            <th scope="col" className="r">
              Request
            </th>
            <th scope="col" className="r">
              Token
            </th>
            <th scope="col" className="r">
              Spend
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.label}>
              <td className="m">{row.label}</td>
              <td className="r">{fmtInt(row.requests)}</td>
              <td className="r">{fmtCompact(row.tokens)}</td>
              <td className="r">{fmtUsd(row.spend, row.spend < 0.01 ? 4 : 2)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
