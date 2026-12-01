import type { Metadata } from "next";
import { SignInProblem, Unavailable } from "@/features/auth/auth-forms";
import { safeNext } from "@/lib/safe-next";
import { authEnv } from "../auth-env";

export const metadata: Metadata = { title: "Sign up" };

/** Like /signin, but starts AuthKit on its sign-up screen. Renders only problems (see /signin). */
export default async function Page({ searchParams }: { searchParams: Promise<{ next?: string; error?: string }> }) {
  const { next, error } = await searchParams;
  const env = authEnv();
  if (env.mode !== "live" || !env.configured) return <Unavailable env={env} />;
  return <SignInProblem code={error ?? "unavailable"} next={safeNext(next)} signUp />;
}
