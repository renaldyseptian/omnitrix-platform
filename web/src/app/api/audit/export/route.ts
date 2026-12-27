import { NextResponse } from "next/server";
import { apiText } from "@/lib/api";

export async function GET() {
  const result = await apiText("/api/audit/export");

  if (!result.ok) {
    return NextResponse.json({ message: result.error }, { status: result.status || 502 });
  }

  const stamp = new Date().toISOString().slice(0, 10);
  return new NextResponse(result.data, {
    status: 200,
    headers: {
      "content-type": "application/x-ndjson; charset=utf-8",
      "content-disposition": `attachment; filename="omnitrix-audit-${stamp}.jsonl"`,
      "cache-control": "no-store",
    },
  });
}
