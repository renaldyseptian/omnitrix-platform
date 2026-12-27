import { NextResponse } from "next/server";
import { apiSend } from "@/lib/api";

type DeployBody = {
  node?: unknown;
  model?: unknown;
  lan_ip?: unknown;
  ctx?: unknown;
  port?: unknown;
  flags?: unknown;
};

export async function POST(request: Request) {
  let body: DeployBody;
  try {
    body = (await request.json()) as DeployBody;
  } catch {
    return NextResponse.json({ message: "Body permintaan tidak valid." }, { status: 400 });
  }

  if (typeof body.node !== "string" || typeof body.model !== "string") {
    return NextResponse.json({ message: "node dan model wajib diisi." }, { status: 400 });
  }
  if (typeof body.lan_ip !== "string" || !body.lan_ip.trim()) {
    return NextResponse.json({ message: "lan_ip wajib diisi." }, { status: 400 });
  }

  const payload = {
    node: body.node,
    model: body.model,
    lan_ip: body.lan_ip.trim(),
    ctx: typeof body.ctx === "number" ? body.ctx : undefined,
    port: typeof body.port === "number" ? body.port : undefined,
    flags: typeof body.flags === "string" ? body.flags : undefined,
  };

  const result = await apiSend<{ deployment_id: string; status: string }>(
    "POST",
    "/api/deploy",
    payload,
  );

  if (!result.ok) {
    return NextResponse.json({ message: result.error }, { status: result.status || 502 });
  }

  return NextResponse.json(result.data);
}
