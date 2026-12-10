/**
 * Cookies. The session cookie is HttpOnly (scripts can't read it), Secure (https only; browsers
 * also allow localhost), SameSite=Strict (never sent from another site) and __Host- prefixed
 * (only this exact host, path /, can set or receive it).
 *
 * The sign-in cookie only ties a sign-in in progress to the browser that started it, so another
 * site can't finish a sign-in in your browser. It must be SameSite=Lax: WorkOS sends the browser
 * back to us from another site.
 */
import type { CookieOptions, Request, Response } from "express";

export const SESSION_COOKIE = "__Host-isc_session";
export const SIGN_IN_COOKIE = "__Host-isc_signin";
/** Demo mode only (APP_MODE=demo): the visitor's demo session. Same rules as the session cookie. */
export const DEMO_COOKIE = "__Host-isc_demo";

const base: CookieOptions = { httpOnly: true, secure: true, path: "/" };

export function readCookie(req: Request, name: string): string | null {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) {
      const value = part.slice(i + 1).trim();
      return /^[A-Za-z0-9_-]{20,200}$/.test(value) ? value : null;
    }
  }
  return null;
}

export const setSessionCookie = (res: Response, token: string, maxAgeMs: number) =>
  res.cookie(SESSION_COOKIE, token, { ...base, sameSite: "strict", maxAge: maxAgeMs });
export const clearSessionCookie = (res: Response) => res.clearCookie(SESSION_COOKIE, { ...base, sameSite: "strict" });

export const setDemoCookie = (res: Response, token: string, maxAgeMs: number) =>
  res.cookie(DEMO_COOKIE, token, { ...base, sameSite: "strict", maxAge: maxAgeMs });

export const setSignInCookie = (res: Response, state: string, maxAgeMs: number) =>
  res.cookie(SIGN_IN_COOKIE, state, { ...base, sameSite: "lax", maxAge: maxAgeMs });
export const clearSignInCookie = (res: Response) => res.clearCookie(SIGN_IN_COOKIE, { ...base, sameSite: "lax" });

/** The session token an app sends: Authorization: Bearer <token>. */
export function bearerToken(req: Request): string | null {
  return /^Bearer ([A-Za-z0-9_-]{20,200})$/.exec(req.headers.authorization ?? "")?.[1] ?? null;
}
