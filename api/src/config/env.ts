/**
 * Settings, read once at startup and checked before anything else runs. The server refuses to
 * start when a setting is missing, malformed or still a placeholder, and in production when it
 * would weaken security (plain-HTTP origins, the database owner role, a Valkey without a password).
 * Error messages name the setting and the problem, never its value.
 */
import { join } from "node:path";
import { z } from "zod";

export type Env = {
  nodeEnv: "development" | "test" | "production";
  /** live: the real network, with sign-in. demo: private fictional workspaces, no sign-in (APP_MODE). */
  mode: "live" | "demo";
  host: string;
  port: number;
  databaseUrl: string;
  databaseOwnerRole: string;
  valkeyUrl: string;
  corsOrigins: string[];
  /** Sign-in settings. In demo mode only webAppUrl and trustCloudflare are set (there is no sign-in). */
  auth: AuthConfig;
  /** Demo mode's settings; null in live mode. */
  demo: DemoEnv | null;
  /** The bundled demo media (avatars, photos, GIFs); web/assets/seed until Phase 5 moves files to R2. */
  seedMediaDir: string;
};

export type DemoEnv = {
  /** The demo database as ischoolie_demo_seed (fills, resets and deletes demo workspaces). */
  seedDatabaseUrl: string;
  retentionDays: number;
  provisionLimitPerHour: number;
};

/** Sign-in settings (Phase 3). */
export type AuthConfig = {
  workosClientId: string;
  workosApiKey: string;
  /** Where WorkOS sends people back: this API's /v1/auth/callback. */
  workosRedirectUri: string;
  /** Where people land after signing in on the web (the web app). */
  webAppUrl: string;
  /** The only addresses an app sign-in may hand its one-time code to (exact match). */
  appRedirectUris: string[];
  /** Behind Cloudflare: take the visitor's address from CF-Connecting-IP. Otherwise never trust headers for it. */
  trustCloudflare: boolean;
};

export class EnvError extends Error {
  constructor(readonly problems: string[]) {
    super(`Invalid settings:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    this.name = "EnvError";
  }
}

/** Text that someone left from an example file instead of a real value. */
const PLACEHOLDER =
  /change[-_ ]?me|replace[-_ ]?(me|with|this)|placeholder|your[-_ ]|<[^>]*>|\bx{3,}\b|\bexample\.(com|org|net)\b|^(todo|tbd|secret|password|test|dummy|null|undefined)$/i;
/** Passwords too weak to be anything but a default. */
const WEAK_PASSWORDS = new Set(["", "postgres", "password", "secret", "admin", "root", "ischoolie", "valkey", "redis", "changeme"]);

export const isPlaceholder = (value: string) => PLACEHOLDER.test(value.trim());

const ROLE = /^[a-z_][a-z0-9_]{0,62}$/;

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]),
  APP_MODE: z.enum(["live", "demo"]).default("live"),
  HOST: z.string().min(1).default("127.0.0.1"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: z.string().min(1),
  DATABASE_OWNER_ROLE: z.string().regex(ROLE, "must be a PostgreSQL role name"),
  VALKEY_URL: z.string().min(1),
  CORS_ORIGINS: z.string().min(1),
  WORKOS_CLIENT_ID: z.string().min(1),
  WORKOS_API_KEY: z.string().min(1),
  WORKOS_REDIRECT_URI: z.string().min(1),
  WEB_APP_URL: z.string().min(1),
  APP_REDIRECT_URIS: z.string().min(1),
  TRUST_CLOUDFLARE: z.enum(["true", "false"]).default("false"),
  SEED_MEDIA_DIR: z.string().min(1).default(join(__dirname, "..", "..", "..", "web", "assets", "seed")),
});

/** Demo mode has no sign-in (no WorkOS, no app sign-in), and its own database settings. */
const demoSchema = schema.omit({ WORKOS_CLIENT_ID: true, WORKOS_API_KEY: true, WORKOS_REDIRECT_URI: true, APP_REDIRECT_URIS: true }).extend({
  DEMO_SEED_DATABASE_URL: z.string().min(1),
  DEMO_RETENTION_DAYS: z.coerce.number().int().min(1).max(30).default(7),
  DEMO_PROVISION_LIMIT_PER_HOUR: z.coerce.number().int().min(1).max(10_000).default(20),
});

/** The app's own scheme (iSchoolie's store builds) for app sign-in hand-offs. */
const APP_SCHEME = /^ischoolie:\/\/[a-z0-9/_-]+$/;

/** A serialized origin (scheme://host[:port]) or null when the text isn't one. */
function toOrigin(text: string): string | null {
  if (!URL.canParse(text)) return null;
  const u = new URL(text);
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (u.username || u.password || u.search || u.hash || (u.pathname !== "/" && u.pathname !== "")) return null;
  // Exact host names only: no wildcards or other characters URL parsing lets through.
  if (!/^(?:[a-z0-9-]+\.)*[a-z0-9-]+$|^\[[0-9a-f:.]+\]$/.test(u.hostname)) return null;
  if (text.replace(/\/$/, "") !== u.origin) return null;
  return u.origin;
}

const isLocalHost = (hostname: string) => hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname.endsWith(".localhost");

function checkUrl(name: string, value: string, protocols: string[], problems: string[]): URL | null {
  if (!URL.canParse(value)) {
    problems.push(`${name}: not a valid URL`);
    return null;
  }
  const u = new URL(value);
  if (!protocols.includes(u.protocol)) {
    problems.push(`${name}: must start with ${protocols.map((p) => `${p}//`).join(" or ")}`);
    return null;
  }
  const password = decodeURIComponent(u.password);
  if (isPlaceholder(password) || WEAK_PASSWORDS.has(password.toLowerCase())) {
    problems.push(`${name}: the password is missing, a placeholder or a default (run "pnpm setup" for a random one)`);
  }
  return u;
}

/**
 * Reads and checks the settings. Throws EnvError listing the problems: first every missing or
 * malformed setting at once, then (when those are fine) every deeper problem at once.
 */
export function loadEnv(source: Record<string, string | undefined> = process.env): Env {
  const problems: string[] = [];
  const demoMode = source.APP_MODE?.trim() === "demo";
  const parsed = (demoMode ? demoSchema : schema).safeParse(source);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const name = String(issue.path[0] ?? "settings");
      problems.push(source[name] === undefined || source[name] === "" ? `${name}: missing` : `${name}: ${issue.message}`);
    }
    throw new EnvError(problems);
  }
  const s = parsed.data as z.output<typeof schema> & Partial<z.output<typeof demoSchema>>;
  const production = s.NODE_ENV === "production";

  for (const name of Object.keys((demoMode ? demoSchema : schema).shape)) {
    const value = source[name];
    if (value !== undefined && isPlaceholder(value)) problems.push(`${name}: still a placeholder`);
  }

  const db = checkUrl("DATABASE_URL", s.DATABASE_URL, ["postgres:", "postgresql:"], problems);
  if (db) {
    const user = decodeURIComponent(db.username);
    if (!user) problems.push("DATABASE_URL: no user name");
    // The API must never run as the role that owns the tables (it would bypass row-level security).
    else if (production && (user === s.DATABASE_OWNER_ROLE || user === "postgres")) {
      problems.push("DATABASE_URL: uses the database owner or superuser role; production must use the restricted app role");
    }
    if (db.pathname.length <= 1) problems.push("DATABASE_URL: no database name");
  }
  if (demoMode) {
    const seed = checkUrl("DEMO_SEED_DATABASE_URL", s.DEMO_SEED_DATABASE_URL!, ["postgres:", "postgresql:"], problems);
    if (seed && decodeURIComponent(seed.username) !== "ischoolie_demo_seed") problems.push("DEMO_SEED_DATABASE_URL: must sign in as ischoolie_demo_seed");
    if (seed && db && seed.pathname !== db.pathname) problems.push("DEMO_SEED_DATABASE_URL: must be the same database as DATABASE_URL (the demo database)");
  }

  const valkey = checkUrl("VALKEY_URL", s.VALKEY_URL, ["redis:", "rediss:"], problems);
  if (valkey && !valkey.password) problems.push("VALKEY_URL: no password");

  const origins: string[] = [];
  for (const raw of s.CORS_ORIGINS.split(",").map((o) => o.trim()).filter(Boolean)) {
    const origin = toOrigin(raw);
    if (!origin) {
      problems.push(`CORS_ORIGINS: "${raw.slice(0, 80)}" is not an origin like https://app.example.org (no path, no wildcard)`);
      continue;
    }
    const u = new URL(origin);
    if (production && u.protocol !== "https:") problems.push(`CORS_ORIGINS: ${origin} must use https in production`);
    if (production && isLocalHost(u.hostname)) problems.push(`CORS_ORIGINS: ${origin} is a local address, not allowed in production`);
    origins.push(origin);
  }
  if (!origins.length && !problems.some((p) => p.startsWith("CORS_ORIGINS"))) problems.push("CORS_ORIGINS: no origins listed");

  // ---- sign-in
  const httpsOrLocal = (name: string, value: string): URL | null => {
    if (!URL.canParse(value)) {
      problems.push(`${name}: not a valid URL`);
      return null;
    }
    const u = new URL(value);
    if (u.protocol !== "https:" && !(u.protocol === "http:" && !production && isLocalHost(u.hostname))) {
      problems.push(`${name}: must use https${production ? "" : " (or http on localhost while developing)"}`);
      return null;
    }
    if (u.username || u.password || u.hash) problems.push(`${name}: no credentials or #fragment allowed`);
    return u;
  };
  const callback = demoMode ? null : httpsOrLocal("WORKOS_REDIRECT_URI", s.WORKOS_REDIRECT_URI);
  if (callback && !callback.pathname.endsWith("/v1/auth/callback")) problems.push("WORKOS_REDIRECT_URI: must be this API's /v1/auth/callback address");
  const webApp = httpsOrLocal("WEB_APP_URL", s.WEB_APP_URL);
  const corsBroken = problems.some((p) => p.startsWith("CORS_ORIGINS"));
  if (webApp && !corsBroken && !origins.includes(webApp.origin)) problems.push("WEB_APP_URL: its origin must be listed in CORS_ORIGINS");
  const appRedirects: string[] = [];
  for (const raw of demoMode ? [] : s.APP_REDIRECT_URIS.split(",").map((x) => x.trim()).filter(Boolean)) {
    if (APP_SCHEME.test(raw)) appRedirects.push(raw);
    else if (httpsOrLocal("APP_REDIRECT_URIS", raw)) appRedirects.push(new URL(raw).toString());
  }
  if (!demoMode && !appRedirects.length && !problems.some((p) => p.startsWith("APP_REDIRECT_URIS"))) problems.push("APP_REDIRECT_URIS: none listed");
  if (!demoMode && production && s.WORKOS_API_KEY.startsWith("sk_test_")) problems.push("WORKOS_API_KEY: a WorkOS staging key; production needs the production environment's key");

  if (problems.length) throw new EnvError(problems);
  return {
    nodeEnv: s.NODE_ENV,
    mode: demoMode ? "demo" : "live",
    host: s.HOST,
    port: s.PORT,
    databaseUrl: s.DATABASE_URL,
    databaseOwnerRole: s.DATABASE_OWNER_ROLE,
    valkeyUrl: s.VALKEY_URL,
    corsOrigins: [...new Set(origins)],
    seedMediaDir: s.SEED_MEDIA_DIR,
    demo: demoMode ? { seedDatabaseUrl: s.DEMO_SEED_DATABASE_URL!, retentionDays: s.DEMO_RETENTION_DAYS!, provisionLimitPerHour: s.DEMO_PROVISION_LIMIT_PER_HOUR! } : null,
    auth: {
      workosClientId: demoMode ? "" : s.WORKOS_CLIENT_ID,
      workosApiKey: demoMode ? "" : s.WORKOS_API_KEY,
      workosRedirectUri: demoMode ? "" : s.WORKOS_REDIRECT_URI,
      webAppUrl: s.WEB_APP_URL.replace(/\/+$/, ""),
      appRedirectUris: [...new Set(appRedirects)],
      trustCloudflare: s.TRUST_CLOUDFLARE === "true",
    },
  };
}
