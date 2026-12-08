"use client";
/**
 * Live-mode account screens. Signing in, signing up, email verification and password reset
 * happen on WorkOS AuthKit's hosted pages (src/proxy.ts sends /signin and /signup there); this
 * module renders what's left in the app: sign-in problems, the demo/not-configured notice and
 * username onboarding.
 */
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { safeNext } from "@/lib/safe-next";
import { signOut } from "@/lib/sign-out";
import { ApiError, get, post } from "@/lib/api";
import { TextField } from "@/components/ui/misc";
import { Button } from "@/components/ui/button";
import { validateHandle, NAME_MAX } from "@/shared/text";

export type AuthEnv = {
  mode: "demo" | "live";
  /** Live mode with WorkOS configured. */
  configured: boolean;
};

export function AuthCard({ title, children, footer }: { title: string; children: ReactNode; footer?: ReactNode }) {
  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-[600px] flex-col px-4 pb-10 pt-5 sm:px-8">
      <Link href="/home" aria-label="iSchoolie home" className="mb-6 self-start">
        <img src="/brand/ischoolie-symbol.png" alt="iSchoolie" width={39} height={39} />
      </Link>
      <h1 className="mb-4 px-4 text-[23px] font-extrabold leading-tight sm:text-[31px]">{title}</h1>
      {children}
      {footer && <div className="mt-6 flex flex-wrap justify-center gap-x-2 gap-y-1 px-4 text-post text-accent-text">{footer}</div>}
    </main>
  );
}

function Alert({ tone = "danger", children }: { tone?: "danger" | "info"; children: ReactNode }) {
  return (
    <p role={tone === "danger" ? "alert" : "status"} className={tone === "danger" ? "mx-4 mb-2 rounded-md bg-like-soft px-3 py-2 text-sm text-danger" : "mx-4 mb-2 rounded-md bg-accent-soft px-3 py-2 text-sm text-fg"}>
      {children}
    </p>
  );
}

/** Shown on the account pages when the app runs in demo mode or sign-in isn't configured. */
export function Unavailable({ env }: { env: AuthEnv }) {
  return (
    <AuthCard title={env.mode === "demo" ? "No account needed in the demo" : "Sign-in isn’t available yet"}>
      <p className="px-4 text-fg2">
        {env.mode === "demo"
          ? "This iSchoolie instance runs in demo mode: every visitor gets a private sandbox of fictional people and posts, so there’s nothing to sign in to."
          : "This server is in live mode, but sign-in isn’t configured. Set WORKOS_CLIENT_ID, WORKOS_API_KEY, WORKOS_COOKIE_PASSWORD and NEXT_PUBLIC_WORKOS_REDIRECT_URI (see AUTH_INTEGRATION.md)."}
      </p>
      <div className="mt-6 px-4">
        <Link href="/home" className="inline-flex min-h-[36px] items-center rounded-xl bg-accent px-4 font-semibold text-accent-on">Go to Home</Link>
      </div>
    </AuthCard>
  );
}

/** Why sign-in didn't finish (`?error=` from the WorkOS callback). */
const ERROR_TEXT: Record<string, string> = {
  access_denied: "Sign-in was cancelled.",
  missing_auth_params: "That sign-in link is incomplete. Try again.",
  missing_pkce_cookie: "Sign-in took too long or was finished in another browser. Try again.",
  oauth_state_mismatch: "Sign-in took too long or was finished in another browser. Try again.",
  missing_tokens: "We couldn’t finish signing you in. Try again.",
  sign_in_failed: "We couldn’t sign you in. Try again.",
  unavailable: "Sign-in is temporarily unavailable. Try again in a moment.",
};

/** /signin or /signup with a problem to explain; "Try again" restarts sign-in at AuthKit. */
export function SignInProblem({ code, next, signUp = false }: { code: string; next: string; signUp?: boolean }) {
  const again = `${signUp ? "/signup" : "/signin"}?next=${encodeURIComponent(next)}`;
  return (
    <AuthCard title={signUp ? "Sign up for iSchoolie" : "Log in to iSchoolie"}>
      <Alert>{ERROR_TEXT[code] ?? ERROR_TEXT.sign_in_failed}</Alert>
      <div className="mt-4 flex flex-wrap gap-3 px-4">
        {/* A plain link: starting sign-in sets a cookie and leaves the site, so no prefetching. */}
        <a href={again} className="inline-flex min-h-[40px] items-center rounded-xl bg-accent px-5 font-semibold text-accent-on hover:bg-accent-hover">Try again</a>
        <Link href="/home" className="inline-flex min-h-[40px] items-center rounded-xl border border-line-strong px-5 font-semibold text-fg hover:bg-hover-strong">Go to Home</Link>
      </div>
    </AuthCard>
  );
}

function useNext() {
  const params = useSearchParams();
  return safeNext(params.get("next"));
}

// ------------------------------------------------------------------ onboarding

type OnboardingInfo = { email: string | null; emailVerified: boolean; suggestion: { displayName: string; handle: string } };

export function OnboardingForm({ env }: { env: AuthEnv }) {
  const next = useNext();
  const [info, setInfo] = useState<OnboardingInfo | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [handle, setHandle] = useState("");
  const [availability, setAvailability] = useState<{ handle: string; available: boolean; reason: string | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (env.mode !== "live" || !env.configured) return;
    get<OnboardingInfo>("/onboarding")
      .then((d) => {
        setInfo(d);
        // Suggestions only fill empty fields (never overwrite what the person typed).
        setName((n) => n || d.suggestion.displayName);
        setHandle((h) => h || d.suggestion.handle);
      })
      .catch((e) => {
        if (e instanceof ApiError && e.code === "CONFLICT") window.location.replace(next);
        else if (e instanceof ApiError && e.code === "SIGN_UP_REQUIRED") window.location.replace("/signin?next=/onboarding");
        else setLoadError(e instanceof ApiError ? e.message : "Couldn’t load your account.");
      });
  }, [env, next]);

  const localError = useMemo(() => (handle ? validateHandle(handle) : null), [handle]);
  useEffect(() => {
    if (!handle || localError) return;
    const t = setTimeout(() => {
      get<{ available: boolean; reason: string | null }>(`/onboarding/handle?handle=${encodeURIComponent(handle)}`)
        .then((r) => setAvailability({ handle, ...r }))
        .catch(() => {});
    }, 300);
    return () => clearTimeout(t);
  }, [handle, localError]);

  if (env.mode !== "live" || !env.configured) return <Unavailable env={env} />;
  if (loadError) return <AuthCard title="Something went wrong"><Alert>{loadError}</Alert></AuthCard>;
  if (!info) return <AuthCard title="Setting up…"><p className="px-4 text-fg2" role="status">Loading your account…</p></AuthCard>;

  const handleError = localError ?? (availability?.handle === handle && !availability.available ? availability.reason : null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!name.trim()) return setError("What’s your name?");
    if (!handle || handleError) return setError(handleError ?? "Choose a username.");
    setBusy(true);
    try {
      await post("/onboarding", { handle, displayName: name });
      window.location.assign(next);
    } catch (err) {
      setBusy(false);
      setError(err instanceof ApiError ? err.message : "Couldn’t create your profile.");
    }
  };

  return (
    <AuthCard title="Pick a username" footer={<button type="button" onClick={() => void signOut()} className="hover:underline">Not you? Log out</button>}>
      <p className="px-4 text-fg2">
        Signed in{info.email ? <> as <strong className="text-fg">{info.email}</strong></> : null}. Choose how you’ll appear on iSchoolie — you can change your name later.
      </p>
      {!info.emailVerified && <div className="mt-3"><Alert tone="info">Confirm your email address first: log out, log in again and enter the code we email you.</Alert></div>}
      {error && <div className="mt-3"><Alert>{error}</Alert></div>}
      <form onSubmit={submit} noValidate className="mt-2">
        <TextField label="Name" autoComplete="name" value={name} onChange={setName} max={NAME_MAX} required />
        <TextField
          label="Username"
          autoComplete="username"
          value={handle}
          onChange={(v) => setHandle(v.replace(/^@/, "").replace(/\s/g, ""))}
          countMode="none"
          max={15}
          error={handleError}
          hint={availability?.handle === handle && availability.available ? `@${handle} is available.` : "4–15 letters, numbers or underscores."}
          required
        />
        <div className="px-4 pt-3">
          <Button type="submit" size="lg" full disabled={busy}>{busy ? "Creating profile…" : "Next"}</Button>
        </div>
      </form>
    </AuthCard>
  );
}
