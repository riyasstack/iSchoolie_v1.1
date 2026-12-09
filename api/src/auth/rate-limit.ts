/**
 * Rate limits, counted in Valkey so every API process shares them. Fixed windows: simple, and
 * enough to stop guessing codes or flooding sign-in.
 */
import { Inject, Injectable } from "@nestjs/common";
import { tooMany } from "../common/api-error";
import { STORE, type KeyValueStore } from "./store";

export const LIMITS = {
  /** Starting a sign-in (web or app), per network address. */
  signInStart: { limit: 30, windowSeconds: 600 },
  /** Coming back from WorkOS, per network address. */
  signInCallback: { limit: 30, windowSeconds: 600 },
  /** Swapping an app code for a token, per network address. */
  appToken: { limit: 30, windowSeconds: 600 },
  /** Creating a profile, per account. */
  onboarding: { limit: 20, windowSeconds: 3600 },
  /** Making consent codes, per child. */
  consentCode: { limit: 5, windowSeconds: 3600 },
  /** Entering consent codes (stops guessing), per guardian. */
  consentAccept: { limit: 10, windowSeconds: 3600 },
} as const;

@Injectable()
export class RateLimiter {
  constructor(@Inject(STORE) private readonly store: KeyValueStore) {}

  async check(name: keyof typeof LIMITS, key: string, message = "Too many attempts. Wait a while and try again."): Promise<void> {
    const { limit, windowSeconds } = LIMITS[name];
    const count = await this.store.hit(`rl:${name}:${key}`, windowSeconds);
    if (count > limit) throw tooMany(message, windowSeconds);
  }

  /** The old app's rateLimit(): any key, limit and window. Same default message. */
  async hit(key: string, limit: number, windowSeconds: number, message = "You’re doing that too often. Try again in a moment."): Promise<void> {
    const count = await this.store.hit(`rl:${key}`, windowSeconds);
    if (count > limit) throw tooMany(message, windowSeconds);
  }
}
