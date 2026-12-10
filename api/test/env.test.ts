import { describe, expect, it } from "vitest";
import { EnvError, isPlaceholder, loadEnv } from "../src/config/env";

const good = {
  NODE_ENV: "development",
  DATABASE_URL: "postgresql://ischoolie_app:Zq8v2Lr9TnWm4Kx7@127.0.0.1:5432/ischoolie",
  DATABASE_OWNER_ROLE: "ischoolie_owner",
  VALKEY_URL: "redis://default:Hy3nQ8wPz5Rt2Lm6@127.0.0.1:6379",
  CORS_ORIGINS: "http://localhost:8081",
  WORKOS_CLIENT_ID: "client_01JTESTCLIENT",
  WORKOS_API_KEY: "sk_test_fakekey",
  WORKOS_REDIRECT_URI: "http://localhost:3000/v1/auth/callback",
  WEB_APP_URL: "http://localhost:8081",
  APP_REDIRECT_URIS: "ischoolie://auth",
};
const prod = {
  ...good,
  NODE_ENV: "production",
  DATABASE_URL: "postgresql://ischoolie_app:Zq8v2Lr9TnWm4Kx7@postgres:5432/ischoolie",
  CORS_ORIGINS: "https://app.ischoolie.in,https://admin.ischoolie.in",
  WORKOS_API_KEY: "prod-key-for-tests-only",
  WORKOS_REDIRECT_URI: "https://api.ischoolie.in/v1/auth/callback",
  WEB_APP_URL: "https://app.ischoolie.in",
};

function problems(source: Record<string, string | undefined>): string[] {
  try {
    loadEnv(source);
    return [];
  } catch (e) {
    if (e instanceof EnvError) return e.problems;
    throw e;
  }
}

describe("settings", () => {
  it("accepts a complete development configuration", () => {
    const env = loadEnv(good);
    expect(env).toMatchObject({ nodeEnv: "development", host: "127.0.0.1", port: 3000, corsOrigins: ["http://localhost:8081"] });
  });

  it("accepts a production configuration with https origins and the app role", () => {
    expect(loadEnv(prod).corsOrigins).toEqual(["https://app.ischoolie.in", "https://admin.ischoolie.in"]);
  });

  it("names every missing setting, without values", () => {
    const p = problems({});
    for (const name of ["NODE_ENV", "DATABASE_URL", "DATABASE_OWNER_ROLE", "VALKEY_URL", "CORS_ORIGINS"]) {
      expect(p).toContain(`${name}: missing`);
    }
  });

  it("refuses placeholder values", () => {
    expect(problems({ ...good, CORS_ORIGINS: "https://your-app.example.com" })).toContainEqual(expect.stringMatching(/^CORS_ORIGINS: still a placeholder/));
    expect(problems({ ...good, DATABASE_URL: "postgresql://ischoolie_app:change-me@127.0.0.1:5432/ischoolie" })).toContainEqual(
      expect.stringMatching(/^DATABASE_URL: the password is missing, a placeholder or a default/),
    );
    expect(problems({ ...good, VALKEY_URL: "redis://default:<password>@127.0.0.1:6379" })).not.toEqual([]);
  });

  it("refuses default and missing passwords", () => {
    expect(problems({ ...good, DATABASE_URL: "postgresql://ischoolie_app:postgres@127.0.0.1:5432/ischoolie" })).toHaveLength(1);
    expect(problems({ ...good, DATABASE_URL: "postgresql://ischoolie_app@127.0.0.1:5432/ischoolie" })).toHaveLength(1);
    expect(problems({ ...good, VALKEY_URL: "redis://127.0.0.1:6379" })).toContainEqual(expect.stringMatching(/^VALKEY_URL:/));
  });

  it("never echoes a secret in its messages", () => {
    const secret = "Sup3rS3cretValue_9f8e"; // gitleaks:allow (made up for this test)
    const p = problems({ ...good, NODE_ENV: "production", DATABASE_URL: `postgresql://ischoolie_owner:${secret}@db:5432/ischoolie` });
    expect(p.join("\n")).not.toContain(secret);
  });

  it("refuses the owner role and the superuser in production", () => {
    expect(problems({ ...prod, DATABASE_URL: "postgresql://ischoolie_owner:Zq8v2Lr9TnWm4Kx7@postgres:5432/ischoolie" })).toContainEqual(
      expect.stringMatching(/owner or superuser role/),
    );
    expect(problems({ ...prod, DATABASE_URL: "postgresql://postgres:Zq8v2Lr9TnWm4Kx7@postgres:5432/ischoolie" })).toContainEqual(
      expect.stringMatching(/owner or superuser role/),
    );
  });

  it("requires https, non-local origins in production", () => {
    expect(problems({ ...prod, CORS_ORIGINS: "http://app.ischoolie.in" })).toContain("CORS_ORIGINS: http://app.ischoolie.in must use https in production");
    expect(problems({ ...prod, CORS_ORIGINS: "https://localhost:8081" })).toContain(
      "CORS_ORIGINS: https://localhost:8081 is a local address, not allowed in production",
    );
  });

  it("refuses origins with paths or wildcards", () => {
    expect(problems({ ...good, CORS_ORIGINS: "http://localhost:8081,https://app.ischoolie.in/home" })).toHaveLength(1);
    expect(problems({ ...good, CORS_ORIGINS: "http://localhost:8081,https://*.ischoolie.in" })).toHaveLength(1);
    expect(problems({ ...good, CORS_ORIGINS: " , " })).toEqual(["CORS_ORIGINS: no origins listed"]);
  });

  it("checks URL schemes", () => {
    expect(problems({ ...good, DATABASE_URL: "mysql://u:Zq8v2Lr9TnWm4Kx7@h/db" })).toContain("DATABASE_URL: must start with postgres:// or postgresql://");
    expect(problems({ ...good, VALKEY_URL: "http://default:Hy3nQ8wPz5Rt2Lm6@h:6379" })).toContain("VALKEY_URL: must start with redis:// or rediss://");
  });

  describe("sign-in settings", () => {
    it("reads them, trimming the web app's trailing slash; Cloudflare headers off by default", () => {
      const env = loadEnv({ ...good, WEB_APP_URL: "http://localhost:8081/", APP_REDIRECT_URIS: "ischoolie://auth, https://app.ischoolie.in/auth/app" });
      expect(env.auth).toEqual({
        workosClientId: "client_01JTESTCLIENT",
        workosApiKey: "sk_test_fakekey",
        workosRedirectUri: "http://localhost:3000/v1/auth/callback",
        webAppUrl: "http://localhost:8081",
        appRedirectUris: ["ischoolie://auth", "https://app.ischoolie.in/auth/app"],
        trustCloudflare: false,
      });
      expect(loadEnv({ ...good, TRUST_CLOUDFLARE: "true" }).auth.trustCloudflare).toBe(true);
      expect(problems({ ...good, TRUST_CLOUDFLARE: "yes" })).toHaveLength(1);
    });

    it("sends WorkOS back only to this API's callback, over https outside local development", () => {
      expect(problems({ ...good, WORKOS_REDIRECT_URI: "http://localhost:3000/elsewhere" })).toEqual(["WORKOS_REDIRECT_URI: must be this API's /v1/auth/callback address"]);
      expect(problems({ ...good, WORKOS_REDIRECT_URI: "http://api.ischoolie.in/v1/auth/callback" })).toHaveLength(1);
      expect(problems({ ...prod, WORKOS_REDIRECT_URI: "http://localhost:3000/v1/auth/callback" })).toHaveLength(1);
    });

    it("needs the web app to be an allowed origin", () => {
      expect(problems({ ...good, WEB_APP_URL: "http://localhost:3001" })).toEqual(["WEB_APP_URL: its origin must be listed in CORS_ORIGINS"]);
    });

    it("allows only the app's own scheme or https for app returns", () => {
      expect(problems({ ...good, APP_REDIRECT_URIS: "otherapp://auth" })).toHaveLength(1);
      expect(problems({ ...good, APP_REDIRECT_URIS: "javascript:alert(1)" })).toHaveLength(1);
      expect(problems({ ...prod, APP_REDIRECT_URIS: "http://app.ischoolie.in/auth" })).toHaveLength(1);
    });

    it("refuses a WorkOS staging key in production", () => {
      expect(problems({ ...prod, WORKOS_API_KEY: "sk_test_fakekey" })).toEqual([
        "WORKOS_API_KEY: a WorkOS staging key; production needs the production environment's key",
      ]);
    });
  });

  describe("demo mode (APP_MODE=demo)", () => {
    const { WORKOS_CLIENT_ID: _a, WORKOS_API_KEY: _b, WORKOS_REDIRECT_URI: _c, APP_REDIRECT_URIS: _d, ...noSignIn } = good;
    const demo = {
      ...noSignIn,
      APP_MODE: "demo",
      DATABASE_URL: "postgresql://ischoolie_app:Zq8v2Lr9TnWm4Kx7@127.0.0.1:5432/ischoolie_demo",
      DEMO_SEED_DATABASE_URL: "postgresql://ischoolie_demo_seed:Pw4Nc7Ks2Qd9Xb3M@127.0.0.1:5432/ischoolie_demo",
    };

    it("needs no sign-in settings, and has the demo defaults", () => {
      const env = loadEnv(demo);
      expect(env.mode).toBe("demo");
      expect(env.demo).toEqual({ seedDatabaseUrl: demo.DEMO_SEED_DATABASE_URL, retentionDays: 7, provisionLimitPerHour: 20 });
      expect(env.auth.webAppUrl).toBe("http://localhost:8081");
      expect(env.auth.workosApiKey).toBe("");
      expect(loadEnv(good).mode).toBe("live");
      expect(loadEnv(good).demo).toBeNull();
    });

    it("needs the seed role's address, on the same database, signed in as ischoolie_demo_seed", () => {
      expect(problems({ ...demo, DEMO_SEED_DATABASE_URL: undefined })).toEqual(["DEMO_SEED_DATABASE_URL: missing"]);
      expect(problems({ ...demo, DEMO_SEED_DATABASE_URL: demo.DEMO_SEED_DATABASE_URL.replace("ischoolie_demo_seed", "ischoolie_owner") })).toEqual([
        "DEMO_SEED_DATABASE_URL: must sign in as ischoolie_demo_seed",
      ]);
      expect(problems({ ...demo, DEMO_SEED_DATABASE_URL: demo.DEMO_SEED_DATABASE_URL.replace(/\/ischoolie_demo$/, "/ischoolie") })).toEqual([
        "DEMO_SEED_DATABASE_URL: must be the same database as DATABASE_URL (the demo database)",
      ]);
      expect(problems({ ...demo, DEMO_SEED_DATABASE_URL: "postgresql://ischoolie_demo_seed:postgres@127.0.0.1:5432/ischoolie_demo" })).toHaveLength(1);
    });

    it("checks the demo limits", () => {
      expect(loadEnv({ ...demo, DEMO_RETENTION_DAYS: "3", DEMO_PROVISION_LIMIT_PER_HOUR: "5" }).demo).toMatchObject({ retentionDays: 3, provisionLimitPerHour: 5 });
      expect(problems({ ...demo, DEMO_RETENTION_DAYS: "0" })).toHaveLength(1);
      expect(problems({ ...demo, APP_MODE: "staging" })).toContain('APP_MODE: Invalid option: expected one of "live"|"demo"');
    });
  });

  it("recognises placeholders but not real values", () => {
    for (const v of ["change-me", "CHANGEME", "replace-with-a-long-random-value", "<secret>", "your-key", "xxxx", "TODO"]) expect(isPlaceholder(v)).toBe(true);
    for (const v of ["Zq8v2Lr9TnWm4Kx7", "https://app.ischoolie.in", "ischoolie_owner"]) expect(isPlaceholder(v)).toBe(false);
  });
});
