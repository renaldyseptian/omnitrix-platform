"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { initials } from "@/lib/format";
import { Icon } from "./icons";
import { ThemeToggle } from "./theme-toggle";

const TITLES: Record<string, string> = {
  "/": "Main dashboard",
  "/tokens": "Token traffic",
  "/monitoring": "Monitoring",
  "/cluster": "Cluster",
  "/projects": "Projects",
  "/deploy": "Deploy model",
  "/keys": "API keys",
  "/users": "Users & roles",
  "/audit": "Audit log",
  "/sovereign": "Sovereign posture",
};

export function Topbar({
  user,
}: {
  user: { email: string; name?: string; role: string };
}) {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setOpen(false);
  }, [pathname]);

  useEffect(() => {
    if (!open) return;
    function onPointer(event: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") setOpen(false);
    }
    document.addEventListener("mousedown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  async function logout() {
    setBusy(true);
    try {
      await fetch("/api/auth/logout", { method: "POST" });
    } finally {
      window.location.assign("/login");
    }
  }

  return (
    <header className="topbar">
      <div className="crumbs">
        <b>AMD OMNITRIX</b>
        <span className="crumb-sep" aria-hidden="true">
          /
        </span>
        <span className="now" aria-current="page">
          {TITLES[pathname] ?? pathname.replace("/", "")}
        </span>
      </div>
      <div className="spacer" />
      <ThemeToggle />

      <div className="user-menu" ref={menuRef}>
        <button
          type="button"
          className="btn ghost"
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
        >
          <span className="avatar" aria-hidden="true" style={{ width: 22, height: 22 }}>
            {initials(user.name || user.email)}
          </span>
          <span className="hidden sm:inline">{user.name || user.email}</span>
          <Icon name="chevron" className="ico" />
          <span className="sr-only">Menu pengguna</span>
        </button>

        {open ? (
          <div className="menu" role="menu" aria-label="Menu pengguna">
            <div className="who">
              <b>{user.name || user.email}</b>
              <small>
                {user.email} · {user.role}
              </small>
            </div>
            <Link href="/sovereign" role="menuitem">
              Sovereign posture
            </Link>
            <Link href="/audit" role="menuitem">
              Audit log
            </Link>
            <button
              type="button"
              role="menuitem"
              className="danger"
              onClick={logout}
              disabled={busy}
            >
              {busy ? "Keluar…" : "Keluar"}
            </button>
          </div>
        ) : null}
      </div>
    </header>
  );
}
