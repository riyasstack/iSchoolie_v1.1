import type { Metadata } from "next";
import { SignInProblem, Unavailable } from "@/features/auth/auth-forms";
import { safeNext } from "@/lib/safe-next";
import { authEnv } from "../auth-env";

export const metadata: Metadata = { title: "Log in" };

/**
 * The proxy sends visitors on to WorkOS AuthKit's hosted sign-in (or to `next` when they're
 * signed in already), so this page only renders problems: a failed sign-in (?error=), demo
 * mode, sign-in not configured, or AuthKit unreachable.
 */
export default async function Page({ searchParams }: { searchParams: Promise<{ next?: string; error?: string }> }) {
  const { next, error } = await searchParams;
  const env = authEnv();
  if (env.mode !== "live" || !env.configured) return <Unavailable env={env} />;
  return <SignInProblem code={error ?? "unavailable"} next={safeNext(next)} />;
}
