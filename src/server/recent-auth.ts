/**
 * "Signed in within the last 10 minutes" proof for sensitive actions (changing the password).
 * The access token's `auth_time` claim is checked first (checkRecentAuth); this signed,
 * HttpOnly cookie — set by the sign-in callback, bound to the WorkOS session id and scoped to
 * /auth/password — covers sessions whose tokens don't carry that claim.
 */
import { signToken, verifyCookie } from "@/lib/session-token";

export const RECENT_AUTH_COOKIE = "isc_recent_auth";
export const RECENT_AUTH_SECONDS = 600;
const secret = () => process.env.WORKOS_COOKIE_PASSWORD ?? "";

/** The WorkOS session id (`sid` claim) of an access token, without verifying it (it was just issued). */
export function sessionIdOf(accessToken: string): string | null {
  try {
    const claims = JSON.parse(Buffer.from(accessToken.split(".")[1] ?? "", "base64url").toString("utf8")) as { sid?: unknown };
    return typeof claims.sid === "string" ? claims.sid : null;
  } catch {
    return null;
  }
}

export async function recentAuthCookieValue(sessionId: string): Promise<string> {
  return signToken(`${sessionId}~${Math.floor(Date.now() / 1000)}`, secret());
}

export async function isRecentAuth(cookieValue: string | undefined, sessionId: string | null): Promise<boolean> {
  if (!sessionId || secret().length < 32) return false;
  const token = await verifyCookie(cookieValue, secret());
  if (!token) return false;
  const [sid, at] = token.split("~");
  return sid === sessionId && Date.now() / 1000 - Number(at) <= RECENT_AUTH_SECONDS;
}
