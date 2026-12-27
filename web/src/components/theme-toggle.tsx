"use client";

import { useEffect, useState } from "react";
import { Icon } from "./icons";

type Theme = "light" | "dark";

const STORAGE_KEY = "omnitrix-theme";

export function ThemeToggle() {
  const [theme, setTheme] = useState<Theme>("light");

  useEffect(() => {
    setTheme(document.documentElement.dataset.theme === "dark" ? "dark" : "light");
  }, []);

  function toggle() {
    const next: Theme = theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    try {
      window.localStorage.setItem(STORAGE_KEY, next);
    } catch {
      /* private mode: theme still applies for this page view */
    }
    setTheme(next);
  }

  return (
    <button
      type="button"
      className="btn ghost"
      onClick={toggle}
      title="Ganti tema terang/gelap"
      aria-label={`Ganti tema (sekarang ${theme === "dark" ? "gelap" : "terang"})`}
    >
      <Icon name="theme" className="ico" />
      <span className="hidden sm:inline">Tema</span>
    </button>
  );
}
