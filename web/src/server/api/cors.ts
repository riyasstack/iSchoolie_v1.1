/**
 * The Expo app's web version is hosted on its own address (EAS Hosting), so browsers need
 * permission (CORS) before it may call this API. Only listed addresses get it.
 *
 * It signs in with a bearer token, like the phone app, never with this site's cookies: no
 * credentials are allowed, so another site can't act as someone signed in here.
 *
 * APP_WEB_ORIGINS: comma-separated, e.g. "https://ischoolie.expo.app". Development also allows
 * the Expo dev server (http://localhost:8081).
 */
export function appWebOrigins(): string[] {
  const list = (process.env.APP_WEB_ORIGINS ?? "")
    .split(",")
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter(Boolean);
  if (process.env.NODE_ENV !== "production") list.push("http://localhost:8081");
  return list;
}

export function isAppWebOrigin(origin: string | null | undefined): origin is string {
  return !!origin && appWebOrigins().includes(origin);
}

const ALLOW_HEADERS = "authorization, content-type, x-ischoolie-csrf";
const ALLOW_METHODS = "GET, POST, PUT, PATCH, DELETE";

/** Adds the CORS headers when the request comes from the Expo web app. */
export function withCors(req: Request, res: Response): Response {
  const origin = req.headers.get("origin");
  res.headers.append("vary", "Origin");
  if (isAppWebOrigin(origin)) {
    res.headers.set("access-control-allow-origin", origin);
    res.headers.set("access-control-expose-headers", "x-request-id, retry-after");
  }
  return res;
}

/** Answers the browser's preflight check (OPTIONS). */
export function preflight(req: Request): Response {
  const origin = req.headers.get("origin");
  if (!isAppWebOrigin(origin)) return new Response(null, { status: 403, headers: { vary: "Origin" } });
  return new Response(null, {
    status: 204,
    headers: {
      "access-control-allow-origin": origin,
      "access-control-allow-methods": ALLOW_METHODS,
      "access-control-allow-headers": ALLOW_HEADERS,
      "access-control-max-age": "600",
      vary: "Origin",
    },
  });
}
