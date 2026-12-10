/**
 * Client for the website's JSON API, at EXPO_PUBLIC_API_URL.
 * Phones and browsers both send a bearer token (phones keep it in the system keychain, browsers
 * in local storage). The web version is hosted on its own address (EAS Hosting), so the website
 * allows it by CORS (web/src/server/api/cors.ts) and no cookies are sent.
 */
import Constants from "expo-constants";
import { Platform } from "react-native";
import type { ApiErrorBody } from "@shared/types";

export const isWeb = Platform.OS === "web";

function baseUrl(): string {
  if (process.env.EXPO_PUBLIC_API_URL) return process.env.EXPO_PUBLIC_API_URL.replace(/\/$/, "");
  // Development: the website runs on the same computer as Expo.
  const host = isWeb ? (typeof window === "undefined" ? undefined : window.location.hostname) : Constants.expoConfig?.hostUri?.split(":")[0];
  return `http://${host ?? "localhost"}:3000`;
}
export const API_URL = baseUrl();

let token: string | null = null;
let onSessionEnded = () => {};
export const setToken = (t: string | null) => void (token = t);
export const setSessionEndedHandler = (fn: () => void) => void (onSessionEnded = fn);

export class ApiError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
  }
}
export const errorMessage = (e: unknown) => (e instanceof Error ? e.message : "Something went wrong.");

const auth = (): Record<string, string> => (token ? { authorization: `Bearer ${token}` } : {});

function unwrap<T>(status: number, body: unknown): T {
  if (status >= 200 && status < 300) return (body as { data: T }).data;
  const err = (body as ApiErrorBody | null)?.error;
  if (err?.code === "SESSION_EXPIRED" || err?.code === "SESSION_REQUIRED") onSessionEnded();
  throw new ApiError(err?.code ?? "INTERNAL", err?.message ?? "Something went wrong. Try again.");
}
const offline = () => new ApiError("NETWORK", "Can’t reach iSchoolie. Check your connection and try again.");

export async function api<T>(method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${API_URL}/api${path}`, {
      method,
      signal,
      credentials: "omit",
      headers: { ...auth(), ...(method === "GET" ? {} : { "x-ischoolie-csrf": "1" }), ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (e) {
    if ((e as Error).name === "AbortError") throw e;
    throw offline();
  }
  return unwrap<T>(res.status, await res.json().catch(() => null));
}
export const get = <T,>(path: string, signal?: AbortSignal) => api<T>("GET", path, undefined, signal);

export interface Photo {
  uri: string;
  mimeType?: string;
}
/** Uploads one photo for a post. XMLHttpRequest reads the phone's file directly from its URI. */
export async function uploadPhoto(photo: Photo): Promise<{ id: string }> {
  const form = new FormData();
  if (isWeb) form.append("file", await (await fetch(photo.uri)).blob(), "photo");
  else form.append("file", { uri: photo.uri, name: "photo.jpg", type: photo.mimeType ?? "image/jpeg" } as unknown as Blob);
  form.append("scope", "POST");
  const { status, text } = await new Promise<{ status: number; text: string }>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `${API_URL}/api/media`);
    for (const [k, v] of Object.entries({ ...auth(), "x-ischoolie-csrf": "1" })) xhr.setRequestHeader(k, v);
    xhr.onload = () => resolve({ status: xhr.status, text: xhr.responseText });
    xhr.onerror = () => reject(offline());
    xhr.send(form);
  });
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    // Not JSON (for example a proxy's error page): unwrap reports a general failure.
  }
  return unwrap(status, body);
}

/** Image source for an API media path; private photos need the session. */
export const media = (path: string | null | undefined) => (path ? { uri: `${API_URL}${path}`, headers: auth() } : undefined);
