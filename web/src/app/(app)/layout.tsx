import type { ReactNode } from "react";
import { apiGet, type Health, type KeyRow, type Node } from "@/lib/api";
import { requireSession } from "@/lib/auth";
import { Sidebar } from "@/components/sidebar";
import { Topbar } from "@/components/topbar";

export const dynamic = "force-dynamic";

export default async function AppLayout({ children }: { children: ReactNode }) {
  const session = await requireSession();

  const [fleet, keys, health] = await Promise.all([
    apiGet<Node[]>("/api/fleet"),
    apiGet<KeyRow[]>("/api/keys"),
    apiGet<Health>("/api/health"),
  ]);

  const gatewayOk = health.ok && health.data.status === "ok";
  const gatewayLabel = health.ok
    ? `Gateway ${health.data.status === "ok" ? "sehat" : health.data.status} · v${health.data.version}`
    : "Gateway tidak terjangkau";

  return (
    <>
      <a className="skip-link" href="#main">
        Lewati ke konten
      </a>
      <div className="shell">
        <Sidebar
          user={session.user}
          counts={{
            nodes: fleet.ok ? fleet.data.length : null,
            keys: keys.ok ? keys.data.length : null,
          }}
          gateway={{ ok: gatewayOk, label: gatewayLabel }}
        />
        <div className="main">
          <Topbar user={session.user} />
          <main id="main">{children}</main>
        </div>
      </div>
    </>
  );
}
