import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getSession } from "@/lib/auth";
import { AmdLogo } from "@/components/amd-logo";
import { LoginForm } from "./login-form";

export const metadata: Metadata = { title: "Masuk" };
export const dynamic = "force-dynamic";

export default async function LoginPage() {
  const session = await getSession();
  if (session) redirect("/");

  return (
    <main className="login-wrap">
      <div className="login-box">
        <div className="login-brand">
          <AmdLogo className="amd" />
          <span className="sep" aria-hidden="true" />
          <b>OMNITRIX</b>
        </div>

        <h1>Masuk ke platform</h1>
        <p className="login-sub">Sovereign AI control plane · akses operator</p>

        <LoginForm />

        <div className="login-foot">
          <b>Peran diambil dari gateway.</b> Otorisasi sebenarnya tetap di LiteLLM;
          UI hanya menyembunyikan aksi yang tidak diizinkan.
        </div>
      </div>
    </main>
  );
}
