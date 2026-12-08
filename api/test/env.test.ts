import { describe, expect, it } from "vitest";
import { EnvError, isPlaceholder, loadEnv } from "../src/config/env";

const good = {
  NODE_ENV: "development",
  DATABASE_URL: "postgresql://ischoolie_app:Zq8v2Lr9TnWm4Kx7@127.0.0.1:5432/ischoolie",
  DATABASE_OWNER_ROLE: "ischoolie_owner",
  VALKEY_URL: "redis://default:Hy3nQ8wPz5Rt2Lm6@127.0.0.1:6379",
  CORS_ORIGINS: "http://localhost:8081",
};
const prod = {
  ...good,
  NODE_ENV: "production",
  DATABASE_URL: "postgresql://ischoolie_app:Zq8v2Lr9TnWm4Kx7@postgres:5432/ischoolie",
  CORS_ORIGINS: "https://app.ischoolie.in,https://admin.ischoolie.in",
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
    expect(problems({ ...good, CORS_ORIGINS: "https://app.ischoolie.in/home" })).toHaveLength(1);
    expect(problems({ ...good, CORS_ORIGINS: "https://*.ischoolie.in" })).toHaveLength(1);
    expect(problems({ ...good, CORS_ORIGINS: " , " })).toEqual(["CORS_ORIGINS: no origins listed"]);
  });

  it("checks URL schemes", () => {
    expect(problems({ ...good, DATABASE_URL: "mysql://u:Zq8v2Lr9TnWm4Kx7@h/db" })).toContain("DATABASE_URL: must start with postgres:// or postgresql://");
    expect(problems({ ...good, VALKEY_URL: "http://default:Hy3nQ8wPz5Rt2Lm6@h:6379" })).toContain("VALKEY_URL: must start with redis:// or rediss://");
  });

  it("recognises placeholders but not real values", () => {
    for (const v of ["change-me", "CHANGEME", "replace-with-a-long-random-value", "<secret>", "your-key", "xxxx", "TODO"]) expect(isPlaceholder(v)).toBe(true);
    for (const v of ["Zq8v2Lr9TnWm4Kx7", "https://app.ischoolie.in", "ischoolie_owner"]) expect(isPlaceholder(v)).toBe(false);
  });
});
