/**
 * Startup configuration checks (Node runtime only).
 * - APP_MODE must be "demo" or "live" (independent of NODE_ENV; no implicit default).
 * - demo: SESSION_SECRET must be strong.
 * - live: sign-in (WorkOS AuthKit) needs WORKOS_CLIENT_ID, WORKOS_COOKIE_PASSWORD (32+
 *   characters) and NEXT_PUBLIC_WORKOS_REDIRECT_URI; WORKOS_API_KEY is needed for password
 *   changes from Settings. Missing pieces are reported by name only (never values). Live mode
 *   never falls back to demo.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { env } = await import("./server/env");
  const { log } = await import("./server/log");
  const mode = env.mode; // throws on invalid APP_MODE
  if (mode === "demo") {
    void env.sessionSecret; // throws if missing/weak
    log("info", "startup", { mode, note: "Isolated demo workspaces per browser session." });
    return;
  }
  const { workosApiKeySet, workosMissing } = await import("./server/auth/workos");
  const missing = workosMissing();
  if (missing.length) {
    log("error", "startup", { mode, note: "Sign-in isn't configured: everyone browses as a read-only guest until these are set. See AUTH_INTEGRATION.md.", missing });
    return;
  }
  log(workosApiKeySet() ? "info" : "warn", "startup", {
    mode,
    note: "Live network with WorkOS AuthKit sign-in; signed-out visitors are read-only guests.",
    ...(workosApiKeySet() ? {} : { missing: ["WORKOS_API_KEY (password changes from Settings)"] }),
  });
}
