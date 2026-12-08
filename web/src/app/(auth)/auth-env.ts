import { workosConfigured } from "@/server/auth/workos";
import type { AuthEnv } from "@/features/auth/auth-forms";

/** Whether this server signs people in (live mode with WorkOS configured). No network call. */
export function authEnv(): AuthEnv {
  const mode = process.env.APP_MODE === "live" ? "live" : "demo";
  return { mode, configured: mode === "live" && workosConfigured() };
}
