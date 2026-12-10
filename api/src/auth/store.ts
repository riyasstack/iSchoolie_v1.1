/**
 * Short-lived server-side state, kept in Valkey: sign-in flows in progress and rate-limit
 * counters. Shared by every API process, gone after its time limit.
 */
import type { Redis } from "ioredis";

export interface KeyValueStore {
  /** Saves a value for `ttlSeconds`. */
  put(key: string, value: string, ttlSeconds: number): Promise<void>;
  /** Reads and deletes a value in one step (so it can be used only once). */
  take(key: string): Promise<string | null>;
  /** Counts one more event in the current window of `windowSeconds`; returns the count. */
  hit(key: string, windowSeconds: number): Promise<number>;
}

export const STORE = Symbol("STORE");

export class ValkeyStore implements KeyValueStore {
  constructor(private readonly valkey: Redis) {}

  async put(key: string, value: string, ttlSeconds: number) {
    await this.valkey.set(key, value, "EX", ttlSeconds);
  }

  async take(key: string) {
    return this.valkey.getdel(key);
  }

  async hit(key: string, windowSeconds: number) {
    // One round trip, atomic: the first hit of a window also starts its timer.
    const res = await this.valkey.multi().incr(key).expire(key, windowSeconds, "NX").exec();
    const count = res?.[0]?.[1];
    if (typeof count !== "number") throw new Error("rate-limit counter unavailable");
    return count;
  }
}

/** For tests: the same behaviour in memory. */
export class MemoryStore implements KeyValueStore {
  private readonly values = new Map<string, { value: string; until: number }>();
  constructor(private readonly now: () => number = Date.now) {}

  private live(key: string) {
    const v = this.values.get(key);
    if (v && v.until <= this.now()) this.values.delete(key);
    return this.values.get(key);
  }

  async put(key: string, value: string, ttlSeconds: number) {
    this.values.set(key, { value, until: this.now() + ttlSeconds * 1000 });
  }

  async take(key: string) {
    const v = this.live(key);
    this.values.delete(key);
    return v?.value ?? null;
  }

  async hit(key: string, windowSeconds: number) {
    const v = this.live(key);
    const count = (v ? Number(v.value) : 0) + 1;
    this.values.set(key, { value: String(count), until: v?.until ?? this.now() + windowSeconds * 1000 });
    return count;
  }
}
