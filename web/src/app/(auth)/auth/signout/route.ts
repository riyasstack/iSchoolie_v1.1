/**
 * Sign out (POST only, same-origin). Clears the WorkOS session cookie (and any unfinished
 * sign-in verifier cookies) and answers with where the browser goes next: WorkOS's logout URL,
 * which ends the WorkOS session too and then returns to this site's origin (it must be listed
 * under Sign-out redirects in the WorkOS dashboard), or /home when there was no session.
 */
import { NextResponse, type NextRequest } from "next/server";
import { currentSessionId, sessionCookieName, workos, workosConfigured } from "@/server/auth/workos";

export async function POST(req: NextRequest) {
  const origin = req.headers.get("origin");
  const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host");
  if (!origin || new URL(origin).host !== host) {
    return NextResponse.json({ error: { code: "CSRF", message: "Cross-site request rejected." } }, { status: 403 });
  }
  const live = process.env.APP_MODE === "live" && workosConfigured();
  const sessionId = live ? await currentSessionId() : null;
  // WorkOS returns to this site's origin (register it as a sign-out redirect); "/" goes on to /home.
  const redirect = sessionId ? (await workos()).userManagement.getLogoutUrl({ sessionId, returnTo: req.nextUrl.origin }) : "/home";
  const res = NextResponse.json({ data: { redirect } }, { headers: { "cache-control": "no-store" } });
  if (live) {
    const secure = req.nextUrl.protocol === "https:" || req.headers.get("x-forwarded-proto")?.split(",")[0].trim() === "https";
    const domain = process.env.WORKOS_COOKIE_DOMAIN || undefined;
    for (const c of req.cookies.getAll()) {
      if (c.name === sessionCookieName() || c.name.startsWith("wos-auth-verifier")) {
        res.cookies.set(c.name, "", { path: "/", domain, maxAge: 0, httpOnly: true, secure, sameSite: "lax" });
      }
    }
  }
  return res;
}
