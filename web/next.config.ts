import type { NextConfig } from "next";

const securityHeaders = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
];

const nextConfig: NextConfig = {
  reactStrictMode: true,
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
  // The Expo app's browser build lives in public/app (scripts/build-app.mjs). Its own files are
  // served as they are; every other /app address is one of its screens, so it gets index.html.
  // (afterFiles: runs after public files, before dynamic routes such as /[handle].)
  async rewrites() {
    return {
      beforeFiles: [],
      afterFiles: [
        { source: "/app", destination: "/app/index.html" },
        { source: "/app/:path*", destination: "/app/index.html" },
      ],
      fallback: [],
    };
  },
  async redirects() {
    return [{ source: "/feed", destination: "/home", permanent: false }, { source: "/hashtag/:tag", destination: "/search?q=%23:tag", permanent: false }];
  },
};

export default nextConfig;
