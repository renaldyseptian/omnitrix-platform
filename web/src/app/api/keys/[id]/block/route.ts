import { NextResponse } from "next/server";
import { apiSend } from "@/lib/api";

export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const result = await apiSend<unknown>("POST", `/api/keys/${encodeURIComponent(id)}/block`);

  if (!result.ok) {
    return NextResponse.json({ message: result.error }, { status: result.status || 502 });
  }

  return NextResponse.json({ status: "blocked" });
}
