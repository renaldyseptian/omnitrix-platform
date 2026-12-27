import { NextResponse } from "next/server";
import { apiGet, type Deployment } from "@/lib/api";

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const result = await apiGet<Deployment>(`/api/deploy/${encodeURIComponent(id)}`);

  if (!result.ok) {
    return NextResponse.json({ message: result.error }, { status: result.status || 502 });
  }

  return NextResponse.json(result.data);
}
