import type { NextConfig } from "next";

/**
 * Content-Security-Policy (production only: development needs eval and the dev server's socket).
 * Scripts and styles may come only from this site. Inline scripts are still allowed because
 * statically built pages can't carry per-request nonces (Next.js guide "Content Security Policy");
 * a nonce-based policy is the next step. Everything else is locked down: no plugins, no framing,
 * no <base> hijack, network calls only to this site and Ably (live updates), and forms may only
 * post here or hand a sign-in code to the iSchoolie app (ischoolie://) or its web version.
 */
function contentSecurityPolicy(): string {
  const appWeb = (process.env.APP_WEB_ORIGINS ?? "").split(",").map((s) => s.trim().replace(/\/+$/, "")).filter(Boolean);
  const ably = ["https://*.ably.io", "wss://*.ably.io", "https://*.ably.net", "wss://*.ably.net", "https://*.ably-realtime.com", "wss://*.ably-realtime.com"];
  return [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    "font-src 'self' data:",
    `connect-src 'self' ${ably.join(" ")}`,
    "object-src 'none'",
    "base-uri 'self'",
    `form-action 'self' ischoolie: ${appWeb.join(" ")}`.trim(),
    "frame-ancestors 'none'",
  ].join("; ");
}

const securityHeaders = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
  ...(process.env.NODE_ENV === "production" ? [{ key: "Content-Security-Policy", value: contentSecurityPolicy() }] : []),
];

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // web/ is its own project with its own npm lockfile. The pnpm workspace beside it (app/, api/,
  // shared/) keeps a pnpm-lock.yaml at the repo root, which Next would otherwise take as the
  // project root for bundling and for the files Vercel packages.
  turbopack: { root: __dirname },
  outputFileTracingRoot: __dirname,
  // Lets a second dev server (e.g. APP_MODE=live on another port) run beside the default one.
  // Only set when asked for, so the default server's config is unchanged.
  ...(process.env.NEXT_DIST_DIR ? { distDir: process.env.NEXT_DIST_DIR } : {}),
  devIndicators: false,
  experimental: {
    // Next's dev MCP endpoint appends forwarded browser console output to
    // .next/dev/logs/next-development.log. On this setup a restart with an existing log file
    // made the dev watcher react to each write and reload every open tab in a loop.
    mcpServer: false,
    // A dev server that is killed (crash, restart, stopped task) can leave this cache in a state
    // where every page load triggers a rebuild and a full reload, endlessly. Dev starts fresh
    // instead; production builds are unaffected.
    turbopackFileSystemCacheForDev: false,
  },
  poweredByHeader: false,
  serverExternalPackages: ["sharp", "embedded-postgres", "@prisma/client", "pg"],
  // Seed media is read from disk at runtime (storage "seed/" keys), outside the module
  // graph, so serverless bundles must include it explicitly.
  // (Keys are route globs: "[...path]" would be read as a character class, so match all
  // API routes instead.)
  // Production builds only: in `next dev` this setting made the dev server reload every page
  // after each request.
  ...(process.env.NODE_ENV === "production" ? { outputFileTracingIncludes: { "/api/**": ["./assets/seed/**/*"] } } : {}),
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
  async redirects() {
    return [{ source: "/feed", destination: "/home", permanent: false }, { source: "/hashtag/:tag", destination: "/search?q=%23:tag", permanent: false }];
  },
};

export default nextConfig;
