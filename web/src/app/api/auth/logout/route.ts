import { NextResponse } from "next/server";
import { apiLogout } from "@/lib/api";
import { clearAuthCookies } from "@/lib/auth";

export async function POST() {
  // Best effort: revoke server-side, then always clear the local cookies.
  await apiLogout().catch(() => undefined);
  await clearAuthCookies();
  return new NextResponse(null, { status: 204 });
}
