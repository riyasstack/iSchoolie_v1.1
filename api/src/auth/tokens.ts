/**
 * Random secrets and their hashes. Only hashes are ever stored: a copy of the database can't be
 * used to sign in as anyone.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";

/** 256 random bits, URL-safe: session tokens, one-time codes, sign-in state. */
export const newToken = () => randomBytes(32).toString("base64url");

/** The stored form of a token or code. */
export const hashToken = (value: string) => createHash("sha256").update(value, "utf8").digest("base64url");

/** PKCE (S256): the challenge an app sent at the start must match the verifier it sends at the end. */
export const pkceChallenge = (verifier: string) => createHash("sha256").update(verifier, "ascii").digest("base64url");
export const isPkceChallenge = (s: string) => /^[A-Za-z0-9_-]{43}$/.test(s);
export const isPkceVerifier = (s: string) => /^[A-Za-z0-9._~-]{43,128}$/.test(s);

/** Ids for new rows. */
export const newId = () => randomUUID();

/** Codes a person types: 12 characters without look-alikes (0/O, 1/I/L), shown as XXXX-XXXX-XXXX. */
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export function newHumanCode(): string {
  const bytes = randomBytes(12);
  const raw = Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length]).join("");
  return raw.match(/.{4}/g)!.join("-");
}
export const normalizeHumanCode = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "");
export const hashHumanCode = (s: string) => hashToken(`code:${normalizeHumanCode(s)}`);
