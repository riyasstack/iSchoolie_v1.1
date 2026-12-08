"use client";
/** Client fetch wrapper for the JSON API: CSRF header, structured errors, session-expiry signal. */
import type { ApiErrorBody } from "../shared/types";

export class ApiError extends Error {
  constructor(
    public code: string,
    message: string,
    public status: number,
    public details?: unknown,
    public requestId?: string,
  ) {
    super(message);
  }
}

export const SESSION_EVENT = "ischoolie:session-expired";
/** Live mode: a guest (or not-yet-onboarded viewer) tried something that needs an account. */
export const AUTH_PROMPT_EVENT = "ischoolie:account-required";

export async function api<T>(path: string, init: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
  const method = init.method ?? "GET";
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method,
      credentials: "same-origin",
      headers: {
        ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
        ...(method !== "GET" ? { "x-ischoolie-csrf": "1" } : {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: init.signal,
      cache: "no-store",
    });
  } catch (e) {
    if ((e as Error).name === "AbortError") throw e;
    throw new ApiError("NETWORK", "You appear to be offline. Check your connection and try again.", 0);
  }
  let json: unknown = null;
  try {
    json = await res.json();
  } catch {
    if (!res.ok) throw new ApiError("INTERNAL", "Something went wrong. Try again.", res.status);
  }
  if (!res.ok) {
    const err = (json as ApiErrorBody | null)?.error;
    const e = new ApiError(err?.code ?? "INTERNAL", err?.message ?? "Something went wrong. Try again.", res.status, err?.details, err?.requestId);
    if (e.code === "SESSION_EXPIRED" || e.code === "SESSION_REQUIRED") {
      if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(SESSION_EVENT, { detail: e.code }));
    }
    // Prompt only for actions; background reads of account-only data just fail quietly.
    if ((e.code === "SIGN_UP_REQUIRED" || e.code === "ONBOARDING_REQUIRED") && method !== "GET") {
      if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(AUTH_PROMPT_EVENT, { detail: e.code }));
    }
    throw e;
  }
  return (json as { data: T }).data;
}

export const get = <T,>(path: string, signal?: AbortSignal) => api<T>(path, { signal });
export const post = <T,>(path: string, body?: unknown) => api<T>(path, { method: "POST", body: body ?? {} });
export const put = <T,>(path: string, body?: unknown) => api<T>(path, { method: "PUT", body: body ?? {} });
export const patch = <T,>(path: string, body?: unknown) => api<T>(path, { method: "PATCH", body: body ?? {} });
export const del = <T,>(path: string, body?: unknown) => api<T>(path, { method: "DELETE", body });

/**
 * Files above this go up in parts: serverless hosts cap one request body at 4.5 MB
 * (Vercel), below the GIF (15 MB) and video (40 MB) limits. Must match the server's
 * UPLOAD_PART_SIZE (src/server/services/media.ts).
 */
export const UPLOAD_PART_SIZE = 4 * 1024 * 1024;

/** Upload with progress and cancellation (fetch has no upload progress). */
export function uploadFile<T>(
  file: Blob,
  fields: Record<string, string>,
  onProgress: (fraction: number) => void,
  extraFiles: Record<string, Blob> = {},
): { promise: Promise<T>; abort: () => void } {
  if (file.size > UPLOAD_PART_SIZE) return uploadInParts<T>(file, fields, onProgress, extraFiles);
  const xhr = new XMLHttpRequest();
  const promise = new Promise<T>((resolve, reject) => {
    const form = new FormData();
    form.append("file", file, (file as File).name ?? "upload");
    for (const [k, v] of Object.entries(fields)) form.append(k, v);
    for (const [k, b] of Object.entries(extraFiles)) form.append(k, b, `${k}.jpg`);
    xhr.open("POST", "/api/media");
    xhr.setRequestHeader("x-ischoolie-csrf", "1");
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    xhr.onload = () => {
      let body: unknown = null;
      try {
        body = JSON.parse(xhr.responseText);
      } catch {
        /* ignore */
      }
      if (xhr.status >= 200 && xhr.status < 300) resolve((body as { data: T }).data);
      else {
        const err = (body as ApiErrorBody | null)?.error;
        reject(new ApiError(err?.code ?? "INTERNAL", err?.message ?? "Upload failed. Try again.", xhr.status));
      }
    };
    xhr.onerror = () => reject(new ApiError("NETWORK", "Upload failed — check your connection and retry.", 0));
    xhr.onabort = () => reject(new ApiError("ABORTED", "Upload canceled.", 0));
    xhr.send(form);
  });
  return { promise, abort: () => xhr.abort() };
}

/** One XHR (for upload progress), resolving with the response's `data`. */
function sendXhr<T>(method: string, url: string, body: XMLHttpRequestBodyInit, onProgress: (loaded: number) => void, track: (xhr: XMLHttpRequest) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    track(xhr);
    xhr.open(method, url);
    xhr.setRequestHeader("x-ischoolie-csrf", "1");
    if (body instanceof Blob && !body.type) xhr.setRequestHeader("content-type", "application/octet-stream");
    xhr.upload.onprogress = (e) => onProgress(e.loaded);
    xhr.onload = () => {
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(xhr.responseText);
      } catch {
        /* ignore */
      }
      if (xhr.status >= 200 && xhr.status < 300) resolve((parsed as { data: T }).data);
      else {
        const err = (parsed as ApiErrorBody | null)?.error;
        reject(new ApiError(err?.code ?? "INTERNAL", err?.message ?? "Upload failed. Try again.", xhr.status));
      }
    };
    xhr.onerror = () => reject(new ApiError("NETWORK", "Upload failed — check your connection and retry.", 0));
    xhr.onabort = () => reject(new ApiError("ABORTED", "Upload canceled.", 0));
    xhr.send(body);
  });
}

/** Large files: start → 4 MB parts (each retried a few times) → complete. */
function uploadInParts<T>(file: Blob, fields: Record<string, string>, onProgress: (fraction: number) => void, extraFiles: Record<string, Blob>): { promise: Promise<T>; abort: () => void } {
  let current: XMLHttpRequest | null = null;
  let aborted = false;
  const track = (x: XMLHttpRequest) => (current = x);
  const promise = (async () => {
    const start = await sendXhr<{ id: string; partSize: number; parts: number }>("POST", "/api/media/uploads", new Blob([JSON.stringify({ size: file.size })], { type: "application/json" }), () => {}, track);
    let done = 0;
    for (let i = 0; i < start.parts; i++) {
      const part = file.slice(i * start.partSize, Math.min(file.size, (i + 1) * start.partSize));
      for (let attempt = 1; ; attempt++) {
        if (aborted) throw new ApiError("ABORTED", "Upload canceled.", 0);
        try {
          await sendXhr("PUT", `/api/media/uploads/${start.id}/parts/${i}`, part, (loaded) => onProgress(Math.min(0.97, (done + loaded) / file.size)), track);
          break;
        } catch (e) {
          if (aborted || attempt >= 3 || !(e instanceof ApiError) || (e.status >= 400 && e.status < 500)) throw e;
          await new Promise((r) => setTimeout(r, 800 * attempt));
        }
      }
      done += part.size;
    }
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) form.append(k, v);
    for (const [k, b] of Object.entries(extraFiles)) form.append(k, b, `${k}.jpg`);
    const media = await sendXhr<T>("POST", `/api/media/uploads/${start.id}/complete`, form, () => {}, track);
    onProgress(1);
    return media;
  })();
  return {
    promise,
    abort: () => {
      aborted = true;
      current?.abort();
    },
  };
}

export function newClientKey(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function errorMessage(e: unknown): string {
  if (e instanceof ApiError) return e.message;
  if (e instanceof Error) return e.message;
  return "Something went wrong.";
}
