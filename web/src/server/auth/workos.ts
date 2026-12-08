/**
 * Live-mode sign-in through WorkOS AuthKit (APP_MODE=live).
 *
 * WorkOS owns accounts: email + password sign-up and sign-in, email verification, password
 * reset, Google and GitHub, and the session (an encrypted `wos-session` cookie holding a
 * short-lived access token and a rotating refresh token). src/proxy.ts runs AuthKit on every
 * live request, so sessions are verified and refreshed before any page or API route runs;
 * `withAuth()` then reads the result. iSchoolie keeps only profiles, linked to the WorkOS user
 * id through AuthIdentity (provider "workos", see ./auth.ts).
 *
 * The AuthKit package is imported lazily so modules that never sign anyone in (tests, demo
 * mode, scripts) don't load it.
 */
import { log } from "../log";
import type { SignedInAccount } from "./auth";

/** Variables AuthKit needs to sign anyone in. */
const REQUIRED = ["WORKOS_CLIENT_ID", "WORKOS_COOKIE_PASSWORD", "NEXT_PUBLIC_WORKOS_REDIRECT_URI"] as const;

/** Names (never values) of missing or unusable WorkOS settings. */
export function workosMissing(): string[] {
  const missing: string[] = REQUIRED.filter((k) => !process.env[k]?.trim());
  const password = process.env.WORKOS_COOKIE_PASSWORD ?? "";
  if (password && password.length < 32) missing.push("WORKOS_COOKIE_PASSWORD (32+ characters)");
  const redirect = process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI;
  if (redirect && !URL.canParse(redirect)) missing.push("NEXT_PUBLIC_WORKOS_REDIRECT_URI (a full URL)");
  return missing;
}

/** Whether people can sign in (WORKOS_API_KEY is also needed for password changes from settings). */
export function workosConfigured(): boolean {
  return workosMissing().length === 0;
}

export function workosApiKeySet(): boolean {
  return !!process.env.WORKOS_API_KEY?.trim();
}

/** The account behind this request, from the session the proxy verified (null = signed out). */
export async function signedInAccount(): Promise<SignedInAccount | null> {
  if (!workosConfigured()) return null;
  const { withAuth } = await import("@workos-inc/authkit-nextjs");
  let user;
  try {
    ({ user } = await withAuth());
  } catch (e) {
    // Only happens on a path the proxy doesn't cover; the safe answer is "signed out".
    log("warn", "auth.withAuth", { note: "Session unavailable on this path; treating the request as signed out.", error: e instanceof Error ? e.message : String(e) });
    return null;
  }
  if (!user) return null;
  return {
    id: user.id,
    email: user.email,
    emailVerified: user.emailVerified,
    name: [user.firstName, user.lastName].filter(Boolean).join(" ") || user.name || "",
    externalId: user.externalId ?? null,
  };
}

/** The WorkOS session id behind this request (for the logout URL), if any. */
export async function currentSessionId(): Promise<string | null> {
  if (!workosConfigured()) return null;
  const { withAuth } = await import("@workos-inc/authkit-nextjs");
  try {
    return (await withAuth()).sessionId ?? null;
  } catch {
    return null;
  }
}

/**
 * Whether a WorkOS session was revoked (log out, password reset). Expired sessions don't count,
 * and if WorkOS can't be asked the answer is no, until the next check.
 */
export async function workosSessionRevoked(userId: string, sessionId: string): Promise<boolean> {
  if (!workosApiKeySet()) return false;
  try {
    const { data } = await (await workos()).userManagement.listSessions(userId, { limit: 100 });
    return data.some((s) => s.id === sessionId && s.status === "revoked");
  } catch (e) {
    log("warn", "auth.sessionCheck", { error: e instanceof Error ? e.name : "unknown" });
    return false;
  }
}

/** The WorkOS API client (management calls need WORKOS_API_KEY). */
export async function workos() {
  const { getWorkOS } = await import("@workos-inc/authkit-nextjs");
  return getWorkOS();
}

/** Name of the session cookie (WORKOS_COOKIE_NAME, default "wos-session"). */
export const sessionCookieName = () => process.env.WORKOS_COOKIE_NAME || "wos-session";
