import { NextResponse } from "next/server";
import { apiSend, type KeyRow } from "@/lib/api";

type KeyBody = {
  alias?: unknown;
  team_id?: unknown;
  models?: unknown;
  budget?: unknown;
  budget_duration?: unknown;
  rpm?: unknown;
  duration?: unknown;
};

export async function POST(request: Request) {
  let body: KeyBody;
  try {
    body = (await request.json()) as KeyBody;
  } catch {
    return NextResponse.json({ message: "Body permintaan tidak valid." }, { status: 400 });
  }

  const alias = typeof body.alias === "string" ? body.alias.trim() : "";
  if (!alias) {
    return NextResponse.json({ message: "Alias wajib diisi." }, { status: 400 });
  }

  const models = Array.isArray(body.models)
    ? body.models.filter((item): item is string => typeof item === "string")
    : [];

  const payload = {
    alias,
    models,
    team_id: typeof body.team_id === "string" && body.team_id ? body.team_id : undefined,
    budget: typeof body.budget === "number" ? body.budget : undefined,
    budget_duration:
      typeof body.budget_duration === "string" ? body.budget_duration : undefined,
    rpm: typeof body.rpm === "number" ? body.rpm : undefined,
    duration: typeof body.duration === "string" ? body.duration : undefined,
  };

  const result = await apiSend<{ key: string; row: KeyRow }>("POST", "/api/keys", payload);

  if (!result.ok) {
    return NextResponse.json({ message: result.error }, { status: result.status || 502 });
  }

  return NextResponse.json(result.data);
}
