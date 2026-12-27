import { NextResponse } from "next/server";
import { apiGet, type DeployPreflight } from "@/lib/api";

export async function GET(request: Request) {
  const url = new URL(request.url);
  const node = url.searchParams.get("node") ?? "";
  const model = url.searchParams.get("model") ?? "";

  if (!node || !model) {
    return NextResponse.json(
      { ok: false, reasons: ["node dan model wajib diisi"] },
      { status: 400 },
    );
  }

  const result = await apiGet<DeployPreflight>(
    `/api/deploy/preflight?node=${encodeURIComponent(node)}&model=${encodeURIComponent(model)}`,
  );

  if (!result.ok) {
    return NextResponse.json({ message: result.error }, { status: result.status || 502 });
  }

  return NextResponse.json(result.data);
}
