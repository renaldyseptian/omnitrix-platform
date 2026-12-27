"use client";

import { useState, type FormEvent } from "react";

export function LoginForm() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [remember, setRemember] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setPending(true);
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, password, remember }),
      });
      if (!res.ok) {
        const body: unknown = await res.json().catch(() => null);
        const message =
          body && typeof body === "object" && "message" in body
            ? String((body as { message: unknown }).message)
            : "Email atau password salah.";
        setError(message);
        return;
      }
      window.location.assign("/");
    } catch {
      setError("Tidak dapat menghubungi server. Coba lagi.");
    } finally {
      setPending(false);
    }
  }

  return (
    <form onSubmit={onSubmit} noValidate>
      {error ? (
        <div className="login-err" role="alert">
          {error}
        </div>
      ) : null}

      <label className="login-label" htmlFor="email">
        Email
      </label>
      <input
        id="email"
        className="login-input"
        type="email"
        autoComplete="username"
        required
        value={email}
        onChange={(event) => setEmail(event.target.value)}
        aria-invalid={error ? true : undefined}
        placeholder="admin@omnitrix.local"
      />

      <label className="login-label" htmlFor="password">
        Password
      </label>
      <input
        id="password"
        className="login-input"
        type="password"
        autoComplete="current-password"
        required
        value={password}
        onChange={(event) => setPassword(event.target.value)}
        aria-invalid={error ? true : undefined}
      />

      <div className="login-row">
        <input
          type="checkbox"
          id="remember"
          checked={remember}
          onChange={(event) => setRemember(event.target.checked)}
        />
        <label htmlFor="remember">Ingat perangkat ini 30 hari</label>
      </div>

      <button
        type="submit"
        className="btn primary"
        style={{ width: "100%", height: 34 }}
        disabled={pending}
      >
        {pending ? "Memeriksa…" : "Masuk"}
      </button>

      <button
        type="button"
        className="login-sso"
        disabled
        title="SSO belum dikonfigurasi (OIDC/SAML2 belum tersambung)"
        aria-describedby="sso-hint"
      >
        Masuk dengan SSO organisasi
      </button>
      <p id="sso-hint" className="hint" style={{ fontSize: 11, color: "var(--text-dim)", marginTop: 6 }}>
        SSO belum dikonfigurasi — tombol dinonaktifkan sampai IdP tersambung.
      </p>
    </form>
  );
}
