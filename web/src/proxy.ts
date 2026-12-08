/**
 * Request gate (runs before every page and API route).
 *
 * Demo mode: page navigations without a validly signed session cookie are sent to
 * /api/session/start, which provisions an isolated workspace (rate limited) and returns to
 * the requested page. Signature checks only — no DB here. API routes pass straight through.
 *
 * Live mode: WorkOS AuthKit runs on every request. It verifies the session cookie's access
 * token, refreshes it shortly before it expires (the rotated cookie goes back with the
 * response) and hands the session to `withAuth()` in pages and API routes through internal
 * request headers (client-sent copies are always stripped). Then:
 *  - /signin and /signup start AuthKit's hosted sign-in or sign-up, or send people who are
 *    already signed in on to `next`; with `?error=` they show the problem instead;
 *  - signed-out visitors are sent from private pages to /signin?next=…;
 *  - leftover Supabase Auth cookies from before the move are cleared.
 * If AuthKit fails (WorkOS unreachable, bad configuration), requests carry on signed out.
 */
import { NextResponse, type NextRequest } from "next/server";
import { authkit, handleAuthkitProxy, isAuthkitRequestHeader, partitionAuthkitHeaders } from "@workos-inc/authkit-nextjs";
import { SESSION_COOKIE, verifyCookie } from "@/lib/session-token";
import { LEGACY_SUPABASE_COOKIE } from "@/lib/auth-cookie";
import { safeNext } from "@/lib/safe-next";
import { isPrivatePath } from "@/lib/private-paths";

/** Auth flow pages/routes that must work whatever the session state. */
const AUTH_FLOW = /^\/(auth\/|signin|signup)/;

export async function proxy(req: NextRequest) {
  const mode = process.env.APP_MODE;
  if (mode === "live") return liveProxy(req);
  if (mode !== "demo") return NextResponse.next();
  const { pathname, search } = req.nextUrl;
  // API routes check their own session; sign-in pages explain that the demo needs no account.
  if (pathname.startsWith("/api/") || AUTH_FLOW.test(pathname)) return NextResponse.next();
  const token = await verifyCookie(req.cookies.get(SESSION_COOKIE)?.value, process.env.SESSION_SECRET ?? "");
  if (token) return NextResponse.next();
  const url = req.nextUrl.clone();
  url.pathname = "/api/session/start";
  url.search = `?next=${encodeURIComponent(pathname + search)}`;
  return NextResponse.redirect(url, 307);
}

function workosReady(): boolean {
  const redirect = process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI ?? "";
  return !!process.env.WORKOS_CLIENT_ID && (process.env.WORKOS_COOKIE_PASSWORD ?? "").length >= 32 && URL.canParse(redirect);
}

function signInUrl(req: NextRequest): URL {
  const url = req.nextUrl.clone();
  url.pathname = "/signin";
  url.search = `?next=${encodeURIComponent(req.nextUrl.pathname + req.nextUrl.search)}`;
  return url;
}

/** Continue without AuthKit: drop any client-sent copies of its internal headers. */
function passSignedOut(req: NextRequest): NextResponse {
  const headers = new Headers(req.headers);
  for (const name of [...headers.keys()]) if (isAuthkitRequestHeader(name)) headers.delete(name);
  return NextResponse.next({ request: { headers } });
}

const SESSION_COOKIE_NAME = () => process.env.WORKOS_COOKIE_NAME || "wos-session";

async function liveProxy(req: NextRequest): Promise<NextResponse> {
  const { pathname } = req.nextUrl;
  const api = pathname.startsWith("/api/");
  let res: NextResponse;
  let auth: Awaited<ReturnType<typeof authkit>> | null = null;
  // The callback exchanges its code itself (handleAuth); it needs no session check first.
  const callback = workosReady() && pathname === new URL(process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI!).pathname;
  if (workosReady() && !callback) {
    try {
      auth = await authkit(req, {
        redirectUri: process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI,
        screenHint: pathname === "/signup" ? "sign-up" : "sign-in",
      });
    } catch (e) {
      console.error(JSON.stringify({ t: new Date().toISOString(), level: "error", msg: "auth.proxy", error: e instanceof Error ? e.message : String(e) }));
    }
  }

  if (!auth) {
    if (!api && !callback && isPrivatePath(pathname)) {
      res = NextResponse.redirect(signInUrl(req), 307);
      res.headers.set("cache-control", "private, no-store");
    } else {
      res = passSignedOut(req);
    }
  } else if ((pathname === "/signin" || pathname === "/signup") && !req.nextUrl.searchParams.has("error")) {
    // Already signed in: carry on to `next`. Otherwise go to AuthKit's hosted page; it comes back
    // through the callback to this URL, which then forwards to `next`.
    const target = auth.session.user ? safeNext(req.nextUrl.searchParams.get("next")) : auth.authorizationUrl;
    res = handleAuthkitProxy(req, auth.headers, target ? { redirect: target } : {});
  } else if (!auth.session.user && !api && isPrivatePath(pathname)) {
    res = handleAuthkitProxy(req, auth.headers, { redirect: signInUrl(req) });
  } else if (api) {
    // API routes choose their own caching; from AuthKit only a refreshed (or cleared) session
    // cookie goes back to the browser.
    const { requestHeaders, responseHeaders } = partitionAuthkitHeaders(req, auth.headers);
    res = NextResponse.next({ request: { headers: requestHeaders } });
    for (const cookie of responseHeaders.getSetCookie()) {
      if (cookie.startsWith(`${SESSION_COOKIE_NAME()}=`)) res.headers.append("set-cookie", cookie);
    }
  } else {
    res = handleAuthkitProxy(req, auth.headers);
  }
  for (const c of req.cookies.getAll()) if (LEGACY_SUPABASE_COOKIE.test(c.name)) res.cookies.delete(c.name);
  return res;
}

export const config = {
  // Pages and API routes (live sessions are verified and refreshed here); skip Next internals,
  // static assets, the offline page and the Expo app's built files (its pages still pass here).
  matcher: ["/((?!_next/|brand/|favicon|icon|apple-icon|manifest|robots|offline|app/_expo/|app/assets/).*)"],
};
