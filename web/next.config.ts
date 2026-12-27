import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Small runtime image for the VM (12 GiB box shared with Grafana/Prometheus).
  output: "standalone",
  reactStrictMode: true,
  poweredByHeader: false,
  // The control API is reached server-side only. Nothing is proxied to the browser.
  serverExternalPackages: [],
};

export default nextConfig;
