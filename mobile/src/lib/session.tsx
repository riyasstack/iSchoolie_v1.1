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

/**
 * Signs in on the website, in the phone's own browser, and brings back a one-time code. The
 * verifier stays in the app, so a stolen code is useless (PKCE). Null = the person closed it.
 */
async function signInWithBrowser(): Promise<string | null> {
  const verifier = random(32);
  const state = random(16);
  const digest = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, verifier, { encoding: Crypto.CryptoEncoding.BASE64 });
  const challenge = digest.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const redirect = Linking.createURL("auth");
  const result = await WebBrowser.openAuthSessionAsync(`${API_URL}/auth/app?${new URLSearchParams({ challenge, state, redirect })}`, redirect);
  if (result.type !== "success") return null;
  const params = Linking.parse(result.url).queryParams ?? {};
  if (params.state !== state || typeof params.code !== "string") throw new ApiError("AUTH", "Sign-in didn’t finish. Try again.");
  return (await api<{ token: string }>("POST", "/app/token", { code: params.code, verifier })).token;
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const [state, setState] = useState<State>({ status: "loading" });

  /** Removes everything personal from this device. */
  const forget = useCallback(async () => {
    setToken(null);
    if (!isWeb) await SecureStore.deleteItemAsync(KEY);
    qc.clear();
    await Promise.all([Image.clearMemoryCache(), Image.clearDiskCache()]).catch(() => {});
    setState({ status: "out" });
  }, [qc]);

  const load = useCallback(async () => {
    try {
      const saved = isWeb ? null : await SecureStore.getItemAsync(KEY);
      if (!isWeb && !saved) return setState({ status: "out" });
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
        if (isWeb) {
          if (mode === "live") return window.location.assign("/signin?next=/app");
          await api("POST", "/session/start");
        } else {
          const token = mode === "live" ? await signInWithBrowser() : (await api<{ token: string }>("POST", "/app/demo")).token;
          if (!token) return;
          await SecureStore.setItemAsync(KEY, token);
        }
        await load();
      },
      signOut: async () => {
        if (isWeb) {
          const to = await fetch("/auth/signout", { method: "POST" }).then((r) => r.json(), () => null).catch(() => null);
          if (to?.data?.redirect) return window.location.assign(to.data.redirect);
        }
        // Best effort: this device forgets the session even when the server can't be reached.
        else await api("DELETE", "/app/session").catch(() => {});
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
