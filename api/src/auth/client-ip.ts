/**
 * The visitor's network address, for rate limits. Headers are easy to fake, so none is trusted
 * unless the server is known to sit behind Cloudflare (TRUST_CLOUDFLARE=true), and then only
 * Cloudflare's own CF-Connecting-IP. X-Forwarded-For is never used.
 */
import { isIP } from "node:net";
import type { Request } from "express";

export function clientIp(req: Request, trustCloudflare: boolean): string {
  if (trustCloudflare) {
    const cf = req.headers["cf-connecting-ip"];
    if (typeof cf === "string" && isIP(cf.trim())) return cf.trim();
  }
  return req.socket.remoteAddress ?? "unknown";
}
