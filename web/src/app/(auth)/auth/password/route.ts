/**
 * Change (or set) the password of the signed-in account — POST only, same-origin.
 *
 * WorkOS keeps the password, so this hands the person to WorkOS's hosted reset page with a
 * one-time reset link for their own account. Because that skips the emailed link, it requires
 * a recent sign-in (the last 10 minutes): otherwise the person signs in again first (OIDC
 * max_age) and comes back to Settings to continue. Resetting a password ends every session of
 * the account, this one included, so they sign in again with the new password afterwards.
 */
import { NextResponse, type NextRequest } from "next/server";
import { log } from "@/server/log";
import { currentSessionId, signedInAccount, workos, workosApiKeySet, workosConfigured } from "@/server/auth/workos";
import { RECENT_AUTH_COOKIE, RECENT_AUTH_SECONDS as RECENT_SECONDS, isRecentAuth } from "@/server/auth/recent-auth";

const BACK = "/settings/account?password=ready";

export async function POST(req: NextRequest) {
  const origin = req.headers.get("origin");
  const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host");
  if (!origin || new URL(origin).host !== host) {
    return NextResponse.json({ error: { code: "CSRF", message: "Cross-site request rejected." } }, { status: 403 });
  }
  const to = (path: string) => NextResponse.redirect(new URL(path, req.nextUrl.origin), 303);
  if (process.env.APP_MODE !== "live" || !workosConfigured()) return to("/settings/account");
  const account = await signedInAccount();
  if (!account) return to(`/signin?next=${encodeURIComponent("/settings/account")}`);
  if (!workosApiKeySet()) return to("/settings/account?password=unavailable");

  const { checkRecentAuth, getSignInUrl } = await import("@workos-inc/authkit-nextjs");
  const recent = !(await checkRecentAuth({ maxAge: RECENT_SECONDS })).isStale || (await isRecentAuth(req.cookies.get(RECENT_AUTH_COOKIE)?.value, await currentSessionId()));
  if (!recent) {
    // Sign in again (AuthKit forces it when the last sign-in is older than max_age).
    return NextResponse.redirect(await getSignInUrl({ maxAge: RECENT_SECONDS, returnTo: BACK, loginHint: account.email }), 303);
  }
  try {
    const reset = await (await workos()).userManagement.createPasswordReset({ email: account.email });
    return NextResponse.redirect(reset.passwordResetUrl, 303);
  } catch (e) {
    log("error", "auth.passwordReset", { error: e instanceof Error ? e.name : "unknown" });
    return to("/settings/account?password=failed");
  }
}
