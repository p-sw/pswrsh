import type { NextConfig } from "next";

const gatewayPort = process.env.PSWRSH_GATEWAY_PORT ?? "3101";

const nextConfig: NextConfig = {
  cacheComponents: true,
  experimental: {
    // Rewrites to the gateway give up after 30 s by default. An agent's run_command may run
    // for 10 minutes and await_approval waits up to a minute.
    proxyTimeout: 11 * 60 * 1000,
  },
  partialPrefetching: true,
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
  // The consent and agent pages must not be framed by another site (clickjacking an approval).
  async headers() {
    const noFraming = [
      { key: "X-Frame-Options", value: "DENY" },
      { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
    ];
    return [
      { source: "/oauth/:path*", headers: noFraming },
      { source: "/agents", headers: noFraming },
    ];
  },
  async rewrites() {
    return [
      { source: "/mcp", destination: `http://127.0.0.1:${gatewayPort}/mcp` },
      { source: "/.well-known/oauth-authorization-server", destination: "/api/oauth/metadata" },
      { source: "/.well-known/oauth-authorization-server/mcp", destination: "/api/oauth/metadata" },
      { source: "/.well-known/oauth-protected-resource", destination: "/api/oauth/resource" },
      { source: "/.well-known/oauth-protected-resource/mcp", destination: "/api/oauth/resource" },
      { source: "/ws", destination: `http://127.0.0.1:${gatewayPort}/ws` },
      { source: "/api/sessions", destination: `http://127.0.0.1:${gatewayPort}/api/sessions` },
      { source: "/api/sessions/:path*", destination: `http://127.0.0.1:${gatewayPort}/api/sessions/:path*` },
    ];
  },
};

export default nextConfig;
