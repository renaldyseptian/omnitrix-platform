import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { apiMe, REFRESH_COOKIE, TOKEN_COOKIE, type User } from "./api";

/**
 * Session helpers for the BFF. The access token lives in an httpOnly cookie and
 * is only ever read on the server; client components call Next route handlers
 * (or server actions) instead of the control API.
 */

export const ACCESS_MAX_AGE = 60 * 60 * 8; // 8h, per PLATFORM-SPEC §3
export const REFRESH_MAX_AGE = 60 * 60 * 24 * 7;
export const REMEMBER_MAX_AGE = 60 * 60 * 24 * 30;

export type Session = { user: User; token: string };

export async function getToken(): Promise<string | null> {
  const store = await cookies();
  return store.get(TOKEN_COOKIE)?.value ?? null;
}

export async function getRefreshToken(): Promise<string | null> {
  const store = await cookies();
  return store.get(REFRESH_COOKIE)?.value ?? null;
}

/** Reads the session from the cookie and confirms it with GET /api/auth/me. */
export async function getSession(): Promise<Session | null> {
  const token = await getToken();
  if (!token) return null;

  const me = await apiMe();
  if (!me.ok) return null;

  return { user: me.data, token };
}

/** Layout guard: any page under (app) needs a live session. */
export async function requireSession(): Promise<Session> {
  const session = await getSession();
  if (!session) redirect("/login");
  return session;
}

export async function setAuthCookies(
  token: string,
  refresh: string,
  remember = false,
): Promise<void> {
  const store = await cookies();
  // NOT `NODE_ENV === "production"`. The container runs in production mode but
  // the site is served over plain HTTP on the LAN, and browsers silently DISCARD
  // any cookie marked Secure on an http:// origin — login appeared to succeed
  // (the API returned a token) while no cookie was ever stored, so every page
  // rendered logged-out. Secure must follow the actual scheme. Set
  // COOKIE_SECURE=true once TLS terminates in front of the app.
  const secure = process.env.COOKIE_SECURE === "true";

  store.set(TOKEN_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure,
    path: "/",
    maxAge: ACCESS_MAX_AGE,
  });

  if (refresh) {
    store.set(REFRESH_COOKIE, refresh, {
      httpOnly: true,
      sameSite: "lax",
      secure,
      path: "/",
      maxAge: remember ? REMEMBER_MAX_AGE : REFRESH_MAX_AGE,
    });
  }
}

export async function clearAuthCookies(): Promise<void> {
  const store = await cookies();
  store.delete(TOKEN_COOKIE);
  store.delete(REFRESH_COOKIE);
}
