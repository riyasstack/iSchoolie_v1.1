/**
 * Settings, read once at startup and checked before anything else runs. The server refuses to
 * start when a setting is missing, malformed or still a placeholder, and in production when it
 * would weaken security (plain-HTTP origins, the database owner role, a Valkey without a password).
 * Error messages name the setting and the problem, never its value.
 */
import { z } from "zod";

export type Env = {
  nodeEnv: "development" | "test" | "production";
  host: string;
  port: number;
  databaseUrl: string;
  databaseOwnerRole: string;
  valkeyUrl: string;
  corsOrigins: string[];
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
  HOST: z.string().min(1).default("127.0.0.1"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: z.string().min(1),
  DATABASE_OWNER_ROLE: z.string().regex(ROLE, "must be a PostgreSQL role name"),
  VALKEY_URL: z.string().min(1),
  CORS_ORIGINS: z.string().min(1),
});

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
  const parsed = schema.safeParse(source);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const name = String(issue.path[0] ?? "settings");
      problems.push(source[name] === undefined || source[name] === "" ? `${name}: missing` : `${name}: ${issue.message}`);
    }
    throw new EnvError(problems);
  }
  const s = parsed.data;
  const production = s.NODE_ENV === "production";

  for (const name of Object.keys(schema.shape)) {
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

  if (problems.length) throw new EnvError(problems);
  return {
    nodeEnv: s.NODE_ENV,
    host: s.HOST,
    port: s.PORT,
    databaseUrl: s.DATABASE_URL,
    databaseOwnerRole: s.DATABASE_OWNER_ROLE,
    valkeyUrl: s.VALKEY_URL,
    corsOrigins: [...new Set(origins)],
  };
}
