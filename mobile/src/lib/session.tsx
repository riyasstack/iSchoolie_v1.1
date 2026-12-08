import { useQueryClient } from "@tanstack/react-query";
import * as Crypto from "expo-crypto";
import { Image } from "expo-image";
import * as Linking from "expo-linking";
import * as SecureStore from "expo-secure-store";
import * as WebBrowser from "expo-web-browser";
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import type { SessionDTO } from "@shared/types";
import { api, API_URL, ApiError, get, isWeb, setSessionEndedHandler, setToken } from "./api";

type State = { status: "loading" } | { status: "out" } | { status: "in"; me: SessionDTO["actor"] } | { status: "error"; message: string };
interface Session {
  state: State;
  signIn: () => Promise<void>;
  signOut: () => Promise<void>;
  retry: () => Promise<void>;
}
const Ctx = createContext<Session | null>(null);
const KEY = "session";

const random = (bytes: number) => Array.from(Crypto.getRandomBytes(bytes), (b) => b.toString(16).padStart(2, "0")).join("");

/** Where the session token is kept: the system keychain on phones, local storage in browsers. */
function browserStorage(kind: "localStorage" | "sessionStorage"): Storage | null {
  try {
    return window[kind];
  } catch {
    return null;
  }
}
const tokenStore = {
  get: async () => (isWeb ? (browserStorage("localStorage")?.getItem(KEY) ?? null) : SecureStore.getItemAsync(KEY)),
  set: async (t: string) => (isWeb ? browserStorage("localStorage")?.setItem(KEY, t) : SecureStore.setItemAsync(KEY, t)),
  remove: async () => (isWeb ? browserStorage("localStorage")?.removeItem(KEY) : SecureStore.deleteItemAsync(KEY)),
};

/** A PKCE pair: the verifier stays in the app, so a stolen code is useless. */
async function pkce() {
  const verifier = random(32);
  const digest = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, verifier, { encoding: Crypto.CryptoEncoding.BASE64 });
  return { verifier, state: random(16), challenge: digest.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") };
}
const authUrl = (challenge: string, state: string, redirect: string) => `${API_URL}/auth/app?${new URLSearchParams({ challenge, state, redirect })}`;
const exchange = async (code: string, verifier: string) => (await api<{ token: string }>("POST", "/app/token", { code, verifier })).token;
const unfinished = () => new ApiError("AUTH", "Sign-in didn’t finish. Try again.");

/**
 * Phones: signs in on the website, in the phone's own browser, and brings back a one-time code.
 * Null = the person closed it.
 */
async function signInWithBrowser(): Promise<string | null> {
  const { verifier, state, challenge } = await pkce();
  const redirect = Linking.createURL("auth");
  const result = await WebBrowser.openAuthSessionAsync(authUrl(challenge, state, redirect), redirect);
  if (result.type !== "success") return null;
  const params = Linking.parse(result.url).queryParams ?? {};
  if (params.state !== state || typeof params.code !== "string") throw unfinished();
  return exchange(params.code, verifier);
}

/** Browsers: the whole page goes to the website to sign in, which sends it back to /auth. */
const PENDING = "signin";
async function startWebSignIn() {
  const { verifier, state, challenge } = await pkce();
  browserStorage("sessionStorage")?.setItem(PENDING, JSON.stringify({ verifier, state }));
  window.location.assign(authUrl(challenge, state, `${window.location.origin}/auth`));
}
/** The address the page opened at, read before the router changes it (it leaves /auth at once). */
let returned: URL | null = isWeb && typeof window !== "undefined" && window.location.pathname === "/auth" ? new URL(window.location.href) : null;
/** Back from the website with ?code=…&state=…: swap the code for a token. Runs once. */
async function finishWebSignIn(): Promise<string | null> {
  const url = returned;
  returned = null;
  if (!url) return null;
  const store = browserStorage("sessionStorage");
  const pending = JSON.parse(store?.getItem(PENDING) ?? "null") as { verifier: string; state: string } | null;
  store?.removeItem(PENDING);
  const code = url.searchParams.get("code");
  if (!pending || !code || url.searchParams.get("state") !== pending.state) throw unfinished();
  return exchange(code, pending.verifier);
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const [state, setState] = useState<State>({ status: "loading" });

  /** Removes everything personal from this device. */
  const forget = useCallback(async () => {
    setToken(null);
    await tokenStore.remove();
    qc.clear();
    await Promise.all([Image.clearMemoryCache(), Image.clearDiskCache()]).catch(() => {});
    setState({ status: "out" });
  }, [qc]);

  const load = useCallback(async () => {
    try {
      const fresh = isWeb ? await finishWebSignIn() : null;
      if (fresh) await tokenStore.set(fresh);
      const saved = fresh ?? (await tokenStore.get());
      if (!saved) return setState({ status: "out" });
      setToken(saved);
      const s = await get<SessionDTO>("/session");
      setState(s.viewer === "member" ? { status: "in", me: s.actor } : { status: "out" });
    } catch (e) {
      // An ended session has already been handled; being offline doesn't sign anyone out.
      if (e instanceof ApiError && (e.code === "SESSION_EXPIRED" || e.code === "SESSION_REQUIRED")) return;
      setState({ status: "error", message: e instanceof Error ? e.message : "Something went wrong." });
    }
  }, []);

  useEffect(() => {
    setSessionEndedHandler(() => void forget());
    void load();
  }, [forget, load]);

  const value = useMemo<Session>(
    () => ({
      state,
      retry: load,
      signIn: async () => {
        const { mode } = await get<{ mode: "demo" | "live" }>("/health");
        if (mode === "live" && isWeb) return startWebSignIn();
        const token = mode === "live" ? await signInWithBrowser() : (await api<{ token: string }>("POST", "/app/demo")).token;
        if (!token) return;
        await tokenStore.set(token);
        await load();
      },
      signOut: async () => {
        // Best effort: this device forgets the session even when the server can't be reached.
        await api("DELETE", "/app/session").catch(() => {});
        await forget();
      },
    }),
    [state, load, forget],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useSession() {
  const s = useContext(Ctx);
  if (!s) throw new Error("useSession outside SessionProvider");
  return s;
}
/** The signed-in person (screens behind sign-in only). */
export function useMe() {
  const { state } = useSession();
  return state.status === "in" ? state.me : null;
}
