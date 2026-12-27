import { NextResponse } from "next/server";
import { apiSend } from "@/lib/api";

export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const result = await apiSend<void>("DELETE", `/api/keys/${encodeURIComponent(id)}`);

  if (!result.ok) {
    return NextResponse.json({ message: result.error }, { status: result.status || 502 });
  }

  return new NextResponse(null, { status: 204 });
}
