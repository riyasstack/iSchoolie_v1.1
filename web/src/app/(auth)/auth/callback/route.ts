/**
 * WorkOS AuthKit callback (NEXT_PUBLIC_WORKOS_REDIRECT_URI, registered in the WorkOS dashboard).
 * AuthKit sends people here after they sign in or sign up; handleAuth checks the PKCE verifier
 * cookie against `state` (CSRF), exchanges the one-time code for the session, sets the
 * encrypted `wos-session` cookie and returns to the page that started sign-in. New accounts
 * are then sent to /onboarding by the app shell. Failures go to /signin?error=<code>.
 */
import { cookies } from "next/headers";
import { NextResponse, type NextRequest } from "next/server";
import { CallbackError, handleAuth } from "@workos-inc/authkit-nextjs";
import { log } from "@/server/log";
import { workosConfigured } from "@/server/auth/workos";
import { RECENT_AUTH_COOKIE, RECENT_AUTH_SECONDS, recentAuthCookieValue, sessionIdOf } from "@/server/auth/recent-auth";

const handler = handleAuth({
  returnPathname: "/home",
  onSuccess: async ({ accessToken }) => {
    // A sign-in just happened: remember it briefly, for changing the password (see /auth/password).
    const sid = sessionIdOf(accessToken);
    if (!sid) return;
    const secure = new URL(process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI!).protocol === "https:";
    (await cookies()).set(RECENT_AUTH_COOKIE, await recentAuthCookieValue(sid), {
      httpOnly: true, sameSite: "lax", secure, path: "/auth/password", maxAge: RECENT_AUTH_SECONDS,
    });
  },
  onError: async ({ error, request }) => {
    const provider = request.nextUrl.searchParams.get("error");
    const code =
      provider === "access_denied" ? "access_denied" : error instanceof CallbackError ? error.code : "sign_in_failed";
    // Never log the query string: the authorization code is a live credential.
    log("warn", "auth.callback", { code, error: error instanceof Error ? error.name : "unknown" });
    return NextResponse.redirect(new URL(`/signin?error=${code}`, request.nextUrl.origin), 303);
  },
});

export async function GET(req: NextRequest) {
  if (process.env.APP_MODE !== "live" || !workosConfigured()) return NextResponse.redirect(new URL("/signin", req.nextUrl.origin), 303);
  return handler(req);
}
