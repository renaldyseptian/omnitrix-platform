import type { Metadata } from "next";
import { Ubuntu, Ubuntu_Mono } from "next/font/google";
import "./globals.css";

const ubuntu = Ubuntu({
  subsets: ["latin"],
  weight: ["300", "400", "500", "700"],
  display: "swap",
  variable: "--font-ubuntu",
});

const ubuntuMono = Ubuntu_Mono({
  subsets: ["latin"],
  weight: ["400", "700"],
  display: "swap",
  variable: "--font-ubuntu-mono",
});

export const metadata: Metadata = {
  title: {
    default: "OMNITRIX — Sovereign AI Platform",
    template: "%s · OMNITRIX",
  },
  description:
    "AMD OMNITRIX sovereign AI control plane: fleet, token traffic, keys, users, audit, and sovereign posture.",
  applicationName: "OMNITRIX",
  robots: { index: false, follow: false },
};

// Applies the stored theme before first paint so there is no light flash.
const themeScript = `(function(){try{var t=localStorage.getItem("omnitrix-theme");if(t!=="light"&&t!=="dark"){t=window.matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light";}document.documentElement.dataset.theme=t;}catch(e){document.documentElement.dataset.theme="light";}})();`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html
      lang="id"
      data-theme="light"
      suppressHydrationWarning
      className={`${ubuntu.variable} ${ubuntuMono.variable}`}
    >
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
      </head>
      <body>{children}</body>
    </html>
  );
}
