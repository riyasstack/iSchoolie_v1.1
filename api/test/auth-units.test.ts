/** The small sign-in building blocks, without a database. */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { Request } from "express";
import { ageOn, birthDateProblem, parseBirthDate } from "../src/accounts/age";
import { clientIp } from "../src/auth/client-ip";
import { bearerToken, readCookie } from "../src/auth/cookies";
import { RateLimiter } from "../src/auth/rate-limit";
import { MemoryStore } from "../src/auth/store";
import { hashHumanCode, hashToken, isPkceChallenge, isPkceVerifier, newHumanCode, newToken, pkceChallenge } from "../src/auth/tokens";

const req = (headers: Record<string, string>, remoteAddress = "10.0.0.9") => ({ headers, socket: { remoteAddress } }) as unknown as Request;
const at = (iso: string) => Date.parse(`${iso}T12:00:00Z`);

describe("age", () => {
  it("counts whole years, turning a year older on the birthday", () => {
    expect(ageOn("2010-06-15", at("2023-06-14"))).toBe(12);
    expect(ageOn("2010-06-15", at("2023-06-15"))).toBe(13);
    expect(ageOn("2008-12-09", at("2026-12-09"))).toBe(18);
    expect(ageOn("2008-12-10", at("2026-12-09"))).toBe(17);
  });

  it("handles 29 February (a year older on 1 March in other years)", () => {
    expect(ageOn("2012-02-29", at("2025-02-28"))).toBe(12);
    expect(ageOn("2012-02-29", at("2025-03-01"))).toBe(13);
  });

  it("accepts only real calendar dates", () => {
    expect(parseBirthDate("2010-02-30")).toBeNull();
    expect(parseBirthDate("2010-2-3")).toBeNull();
    expect(parseBirthDate("10/02/2010")).toBeNull();
    expect(parseBirthDate("2012-02-29")).toEqual({ y: 2012, m: 2, d: 29 });
  });

  it("refuses dates in the future and implausible years", () => {
    const now = at("2026-12-09");
    expect(birthDateProblem("2027-01-01", now)).toMatch(/future/);
    expect(birthDateProblem("1890-01-01", now)).toMatch(/year/);
    expect(birthDateProblem("2000-01-01", now)).toBeNull();
  });
});

describe("client address for rate limits", () => {
  it("ignores every forwarding header unless told it's behind Cloudflare", () => {
    expect(clientIp(req({ "cf-connecting-ip": "1.2.3.4", "x-forwarded-for": "5.6.7.8" }), false)).toBe("10.0.0.9");
  });

  it("behind Cloudflare, uses CF-Connecting-IP only, and only when it is an address", () => {
    expect(clientIp(req({ "cf-connecting-ip": "1.2.3.4" }), true)).toBe("1.2.3.4");
    expect(clientIp(req({ "cf-connecting-ip": "2001:db8::1" }), true)).toBe("2001:db8::1");
    expect(clientIp(req({ "x-forwarded-for": "5.6.7.8" }), true)).toBe("10.0.0.9");
    expect(clientIp(req({ "cf-connecting-ip": "not an ip" }), true)).toBe("10.0.0.9");
  });
});

describe("tokens and codes", () => {
  it("makes 256-bit URL-safe tokens and stores only their hash", () => {
    const t = newToken();
    expect(t).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(hashToken(t)).not.toBe(t);
    expect(hashToken(t)).toBe(hashToken(t));
    expect(newToken()).not.toBe(t);
  });

  it("checks PKCE S256: the challenge is the verifier's SHA-256, base64url without padding", () => {
    const verifier = newToken();
    expect(isPkceVerifier(verifier)).toBe(true);
    const challenge = pkceChallenge(verifier);
    expect(challenge).toBe(createHash("sha256").update(verifier).digest("base64url"));
    expect(isPkceChallenge(challenge)).toBe(true);
    expect(pkceChallenge(newToken())).not.toBe(challenge);
    expect(isPkceVerifier("short")).toBe(false);
    expect(isPkceChallenge(`${challenge}=`)).toBe(false);
  });

  it("makes typed codes without look-alike characters, forgiving case and dashes", () => {
    for (let i = 0; i < 50; i++) expect(newHumanCode()).toMatch(/^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/);
    const code = newHumanCode();
    expect(hashHumanCode(code.toLowerCase().replace(/-/g, " "))).toBe(hashHumanCode(code));
  });
});

describe("cookies and bearer tokens", () => {
  it("reads only well-formed values", () => {
    const token = newToken();
    expect(readCookie(req({ cookie: `a=b; __Host-isc_session=${token}` }), "__Host-isc_session")).toBe(token);
    expect(readCookie(req({ cookie: "__Host-isc_session=short" }), "__Host-isc_session")).toBeNull();
    expect(readCookie(req({}), "__Host-isc_session")).toBeNull();
    expect(bearerToken(req({ authorization: `Bearer ${token}` }))).toBe(token);
    expect(bearerToken(req({ authorization: `Basic ${token}` }))).toBeNull();
  });
});

describe("rate limits", () => {
  it("allows the limit per window, then refuses with 429 until the window ends", async () => {
    let now = 0;
    const limiter = new RateLimiter(new MemoryStore(() => now));
    for (let i = 0; i < 5; i++) await limiter.check("consentCode", "child");
    await expect(limiter.check("consentCode", "child")).rejects.toMatchObject({ status: 429 });
    await limiter.check("consentCode", "someone-else");
    now += 3600_000;
    await limiter.check("consentCode", "child");
  });
});
