"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { AmdLogo } from "./amd-logo";
import { Icon, type IconName } from "./icons";
import { initials } from "@/lib/format";

type NavItem = {
  href: string;
  label: string;
  icon: IconName;
  badge?: "nodes" | "keys";
};

type NavGroup = { title: string; items: NavItem[] };

const NAV: NavGroup[] = [
  {
    title: "Operate",
    items: [
      { href: "/", label: "Main Dashboard", icon: "grid" },
      { href: "/tokens", label: "Token Traffic", icon: "bars" },
      { href: "/monitoring", label: "Monitoring", icon: "activity" },
    ],
  },
  {
    title: "Infrastructure",
    items: [
      { href: "/cluster", label: "Cluster", icon: "layers", badge: "nodes" },
      { href: "/projects", label: "Projects", icon: "folder" },
      { href: "/deploy", label: "Deploy Model", icon: "shield" },
    ],
  },
  {
    title: "Access",
    items: [
      { href: "/keys", label: "API Keys", icon: "key", badge: "keys" },
      { href: "/users", label: "Users & Roles", icon: "users" },
      { href: "/audit", label: "Audit Log", icon: "file" },
    ],
  },
  {
    title: "Governance",
    items: [{ href: "/sovereign", label: "Sovereign Posture", icon: "shieldCheck" }],
  },
];

export function Sidebar({
  user,
  counts,
  gateway,
}: {
  user: { email: string; name?: string; role: string };
  counts: { nodes: number | null; keys: number | null };
  gateway: { ok: boolean; label: string };
}) {
  const pathname = usePathname();

  return (
    <aside className="side">
      <div className="brand">
        <AmdLogo className="amd" />
        <span className="sep" aria-hidden="true" />
        <div className="name">
          OMNITRIX
          <small>Sovereign AI</small>
        </div>
      </div>

      <nav className="nav" aria-label="Navigasi utama">
        {NAV.map((group) => (
          <div className="nav-group" key={group.title}>
            <div className="nav-head">{group.title}</div>
            {group.items.map((item) => {
              const active =
                item.href === "/" ? pathname === "/" : pathname.startsWith(item.href);
              const badge =
                item.badge === "nodes"
                  ? counts.nodes
                  : item.badge === "keys"
                    ? counts.keys
                    : null;
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  className="nav-item"
                  aria-current={active ? "page" : undefined}
                  title={item.label}
                >
                  <Icon name={item.icon} className="ico" />
                  <span>{item.label}</span>
                  {badge !== null ? <em className="badge">{badge}</em> : null}
                </Link>
              );
            })}
          </div>
        ))}
      </nav>

      <div className="side-foot">
        <span className={gateway.ok ? "dot ok" : "dot crit"} aria-hidden="true" />
        <span className="txt">
          {gateway.ok ? "" : "Gateway tidak terjangkau · "}
          {gateway.label}
        </span>
      </div>

      <div className="side-user">
        <div className="avatar" aria-hidden="true">
          {initials(user.name || user.email)}
        </div>
        <div className="who">
          <span>{user.name || user.email}</span>
          <small>{user.role}</small>
        </div>
      </div>
    </aside>
  );
}
