import type { ReactNode } from "react";

export type IconName =
  | "grid"
  | "bars"
  | "activity"
  | "layers"
  | "folder"
  | "shield"
  | "key"
  | "users"
  | "file"
  | "shieldCheck"
  | "theme"
  | "logout"
  | "chevron"
  | "plus"
  | "copy"
  | "check";

type IconProps = {
  name: IconName;
  className?: string;
};

const FILLED: Record<Exclude<IconName, "activity" | "chevron">, ReactNode> = {
  grid: (
    <>
      <rect x="1" y="1" width="6" height="6" />
      <rect x="9" y="1" width="6" height="6" />
      <rect x="1" y="9" width="6" height="6" />
      <rect x="9" y="9" width="6" height="6" />
    </>
  ),
  bars: <path d="M2 11h2V6H2v5zm3.3 0h2V3h-2v8zm3.4 0h2V8h-2v3zm3.3 0h2V5h-2v6z" />,
  layers: (
    <path d="M8 1L1 4.5v2L8 10l7-3.5v-2L8 1zm0 2.2L12.2 5 8 6.8 3.8 5 8 3.2zM1 8.2l7 3.5 7-3.5V10l-7 3.5L1 10V8.2z" />
  ),
  folder: <path d="M1 3h5l1.5 2H15v9H1V3zm2 4v5h10V7H3z" />,
  shield: (
    <path d="M8 1l6 3v3.5c0 3.4-2.4 6.4-6 7.5-3.6-1.1-6-4.1-6-7.5V4l6-3zm0 2.1L4 5v2.5c0 2.3 1.5 4.4 4 5.4 2.5-1 4-3.1 4-5.4V5l-4-1.9z" />
  ),
  key: (
    <path d="M9.5 2a4.5 4.5 0 00-4.3 5.8L2 11v3h3l1-1v-1h1v-1h1l1.2-1.2A4.5 4.5 0 109.5 2zm1.2 3.3a1.1 1.1 0 110-2.2 1.1 1.1 0 010 2.2z" />
  ),
  users: (
    <path d="M6 8a3 3 0 100-6 3 3 0 000 6zm0 1c-2.7 0-5 1.3-5 3v2h10v-2c0-1.7-2.3-3-5-3zm6.5-1a2.5 2.5 0 100-5 2.5 2.5 0 000 5zm.5 1.2c1.2.5 2 1.3 2 2.3V14h-3v-2c0-1-.4-1.9-1.1-2.6.7-.2 1.4-.2 2.1-.2z" />
  ),
  file: <path d="M3 1h7l3 3v11H3V1zm2 4h6v1.4H5V5zm0 3h6v1.4H5V8zm0 3h4v1.4H5V11z" />,
  shieldCheck: (
    <>
      <path d="M8 1l6 2v5c0 3.3-2.6 6.3-6 7-3.4-.7-6-3.7-6-7V3l6-2zm0 2L4 4.7V8c0 2.2 1.6 4.2 4 4.9 2.4-.7 4-2.7 4-4.9V4.7L8 3z" />
      <path d="M7.2 8.6l-1.5-1.5 1-1 1.5 1.5 2.3-2.3 1 1-3.3 3.3z" />
    </>
  ),
  theme: (
    <path d="M8 1a7 7 0 100 14A7 7 0 008 1zm0 1.6V13.4A5.4 5.4 0 018 2.6z" />
  ),
  logout: <path d="M6 1H2v14h4v-1.6H3.6V2.6H6V1zm3.6 3.6L8.5 5.7l1.6 1.6H5v1.4h5.1l-1.6 1.6 1.1 1.1L13.3 8 9.6 4.6z" />,
  plus: <path d="M7.2 2h1.6v5.2H14v1.6H8.8V14H7.2V8.8H2V7.2h5.2V2z" />,
  copy: (
    <path d="M4 1h8v9H4V1zm1.6 1.6v5.8h4.8V2.6H5.6zM2 4h1.4v9.4H12V14H2V4z" />
  ),
  check: <path d="M13.4 4L6.2 11.2 2.6 7.6l1.1-1.1 2.5 2.5 6.1-6.1 1.1 1.1z" />,
};

export function Icon({ name, className }: IconProps) {
  if (name === "activity") {
    return (
      <svg className={className} viewBox="0 0 16 16" aria-hidden="true" focusable="false">
        <path
          d="M1 8h3l1.5-4L8 13l2-8 1.5 3H15"
          stroke="currentColor"
          strokeWidth="1.4"
          fill="none"
        />
      </svg>
    );
  }

  if (name === "chevron") {
    return (
      <svg className={className} viewBox="0 0 16 16" aria-hidden="true" focusable="false">
        <path d="M4 6l4 4 4-4" stroke="currentColor" strokeWidth="1.5" fill="none" />
      </svg>
    );
  }

  return (
    <svg
      className={className}
      viewBox="0 0 16 16"
      fill="currentColor"
      aria-hidden="true"
      focusable="false"
    >
      {FILLED[name]}
    </svg>
  );
}
