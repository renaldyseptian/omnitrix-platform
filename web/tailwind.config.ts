import type { Config } from "tailwindcss";

/**
 * Tailwind CSS 4 is CSS-first: the design tokens live in `src/app/globals.css`
 * (`@theme inline` maps them onto `--color-*`, `--font-*`, `--radius-*`).
 * This file only pins content discovery for editors/tools that still read it.
 */
const config: Config = {
  content: ["./src/**/*.{ts,tsx}"],
  theme: {
    extend: {},
  },
  plugins: [],
};

export default config;
