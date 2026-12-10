/** Injection tokens for things created outside Nest (in main.ts, or by tests). */
export const DB = Symbol("DB");
export const AUTH_CONFIG = Symbol("AUTH_CONFIG");
/** The live workspace's id (rls.live_workspace_id()), resolved once at startup. */
export const WORKSPACE_ID = Symbol("WORKSPACE_ID");
/** Milliseconds since 1970; tests move time forward. */
export const CLOCK = Symbol("CLOCK");
