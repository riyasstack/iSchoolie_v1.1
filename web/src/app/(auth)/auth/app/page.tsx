import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { AuthCard } from "@/features/auth/auth-forms";
import { AppSignOut } from "@/features/auth/app-sign-out";
import { allowedAppRedirect, isPkceChallenge } from "@/server/auth/app-session";
import { tryResolveRequestContext } from "@/server/auth/context";

export const metadata: Metadata = { title: "Open the app" };

/**
 * Where the mobile app sends people to sign in. They confirm the account here, so an app can't
 * quietly use a sign-in that is already in the browser.
 */
export default async function Page({ searchParams }: { searchParams: Promise<{ challenge?: string; state?: string; redirect?: string }> }) {
  const { challenge = "", state = "", redirect: to = "" } = await searchParams;
  const problem = !isPkceChallenge(challenge) || !/^[A-Za-z0-9_-]{16,100}$/.test(state) || !allowedAppRedirect(to);
  const ctx = problem ? null : await tryResolveRequestContext();
  if (!ctx || ctx.mode !== "live") {
    return (
      <AuthCard title="Open this from the app">
        <p className="px-4 text-fg2">Start signing in from the iSchoolie app on your phone.</p>
      </AuthCard>
    );
  }
  const here = `/auth/app?${new URLSearchParams({ challenge, state, redirect: to })}`;
  if (ctx.viewer === "guest") redirect(`/signin?next=${encodeURIComponent(here)}`);
  if (ctx.viewer === "onboarding") redirect(`/onboarding?next=${encodeURIComponent(here)}`);
  return (
    <AuthCard title="Continue to the app?">
      <form action="/auth/app/approve" method="post" className="flex flex-col gap-4 px-4">
        <p className="text-fg2">The iSchoolie app will be signed in as <b className="text-fg">@{ctx.actor.handle}</b>.</p>
        <input type="hidden" name="challenge" value={challenge} />
        <input type="hidden" name="state" value={state} />
        <input type="hidden" name="redirect" value={to} />
        <button type="submit" className="min-h-[49px] rounded-xl bg-accent px-8 font-semibold text-accent-on hover:bg-accent-hover">Continue</button>
        <AppSignOut />
      </form>
    </AuthCard>
  );
}
