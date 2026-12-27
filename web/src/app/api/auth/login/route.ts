import { NextResponse } from "next/server";
import { apiLogin } from "@/lib/api";
import { setAuthCookies } from "@/lib/auth";

type LoginBody = { email?: unknown; password?: unknown; remember?: unknown };

export async function POST(request: Request) {
  let body: LoginBody;
  try {
    body = (await request.json()) as LoginBody;
  } catch {
    return NextResponse.json({ message: "Body permintaan tidak valid." }, { status: 400 });
  }

  const email = typeof body.email === "string" ? body.email.trim() : "";
  const password = typeof body.password === "string" ? body.password : "";

  if (!email || !password) {
    return NextResponse.json(
      { message: "Email dan password wajib diisi." },
      { status: 400 },
    );
  }

  const result = await apiLogin(email, password);
  if (!result.ok) {
    // 401 from the API is a credential problem; transport failures are 502 here.
    const status = result.status === 401 ? 401 : result.status === 403 ? 403 : 502;
    return NextResponse.json({ message: result.error }, { status });
  }

  await setAuthCookies(result.data.token, result.data.refresh, body.remember === true);

  // The token pair never leaves the server; the browser only gets the profile.
  return NextResponse.json({ user: result.data.user });
}
