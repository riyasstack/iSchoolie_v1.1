/**
 * The HTTP protections every route gets, tested through real requests against the app with fake
 * dependencies (no database or Valkey needed).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { createApp } from "../src/app";
import type { Probe } from "../src/infra/probes";

const ALLOWED = "https://app.ischoolie.in";

function fakeProbe(name: string): Probe & { fail: boolean; slow: boolean } {
  const p = {
    name,
    fail: false,
    slow: false,
    check: () => (p.slow ? new Promise<void>(() => {}) : p.fail ? Promise.reject(new Error("down")) : Promise.resolve()),
  };
  return p;
}

const db = fakeProbe("database");
const valkey = fakeProbe("valkey");
let app: NestExpressApplication;
let closed = false;

beforeAll(async () => {
  app = await createApp({ nodeEnv: "test", corsOrigins: [ALLOWED] }, { probes: [db, valkey], shutdown: [async () => void (closed = true)] });
  await app.init();
});
afterAll(async () => {
  await app.close();
});

const http = () => request(app.getHttpServer());

describe("GET /v1/health", () => {
  it("answers 200 when the database and Valkey answer", async () => {
    const res = await http().get("/v1/health").expect(200);
    expect(res.body).toEqual({ status: "ok", checks: { database: "ok", valkey: "ok" } });
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("answers 503 naming the failed dependency, without details", async () => {
    db.fail = true;
    try {
      const res = await http().get("/v1/health").expect(503);
      expect(res.body).toEqual({ status: "error", checks: { database: "error", valkey: "ok" } });
    } finally {
      db.fail = false;
    }
  });

  it("answers 503 when a dependency hangs (2 s timeout)", async () => {
    valkey.slow = true;
    try {
      const res = await http().get("/v1/health").expect(503);
      expect(res.body.checks).toEqual({ database: "ok", valkey: "error" });
    } finally {
      valkey.slow = false;
    }
  });

  it("exists only under /v1", async () => {
    await http().get("/health").expect(404);
    await http().get("/v2/health").expect(404);
  });
});

describe("security headers (Helmet)", () => {
  it("sends strict headers and hides the framework", async () => {
    const res = await http().get("/v1/health");
    expect(res.headers["content-security-policy"]).toBe("default-src 'none';frame-ancestors 'none'");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["strict-transport-security"]).toMatch(/max-age=\d+/);
    expect(res.headers["x-frame-options"]).toBe("SAMEORIGIN");
    expect(res.headers["cross-origin-resource-policy"]).toBe("same-site");
    expect(res.headers["referrer-policy"]).toBe("no-referrer");
    expect(res.headers["x-powered-by"]).toBeUndefined();
  });
});

describe("CORS allowlist", () => {
  it("allows a listed origin, with credentials", async () => {
    const res = await http().get("/v1/health").set("Origin", ALLOWED);
    expect(res.headers["access-control-allow-origin"]).toBe(ALLOWED);
    expect(res.headers["access-control-allow-credentials"]).toBe("true");
  });

  it("gives no CORS permission to any other origin", async () => {
    for (const origin of ["https://evil.example", "https://app.ischoolie.in.evil.example", "null"]) {
      const res = await http().get("/v1/health").set("Origin", origin);
      expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    }
  });

  it("answers preflight checks only for listed origins", async () => {
    const ok = await http().options("/v1/health").set("Origin", ALLOWED).set("Access-Control-Request-Method", "POST");
    expect(ok.headers["access-control-allow-origin"]).toBe(ALLOWED);
    expect(ok.headers["access-control-allow-methods"]).toContain("POST");
    const bad = await http().options("/v1/health").set("Origin", "https://evil.example").set("Access-Control-Request-Method", "POST");
    expect(bad.headers["access-control-allow-origin"]).toBeUndefined();
  });
});

describe("cross-origin protection for writes", () => {
  it("rejects a state-changing request from another site", async () => {
    await http().post("/v1/health").set("Origin", "https://evil.example").set("Host", "api.ischoolie.in").send({}).expect(403);
    await http().post("/v1/health").set("Sec-Fetch-Site", "cross-site").send({}).expect(403);
  });

  it("lets listed origins and non-browser clients through to routing", async () => {
    await http().post("/v1/health").set("Origin", ALLOWED).set("Host", "api.ischoolie.in").send({}).expect(404);
    await http().post("/v1/health").send({}).expect(404);
  });
});

describe("request bodies", () => {
  it("refuses JSON bodies over 100 KB with 413", async () => {
    const big = JSON.stringify({ text: "a".repeat(101 * 1024) });
    const res = await http().post("/v1/health").set("Content-Type", "application/json").send(big).expect(413);
    expect(res.body).toEqual({ error: { code: "PAYLOAD_TOO_LARGE", message: "Request body is larger than 100kb.", requestId: res.headers["x-request-id"] } });
  });

  it("accepts a body just under the limit (then routing answers)", async () => {
    const ok = JSON.stringify({ text: "a".repeat(99 * 1024) });
    await http().post("/v1/health").set("Content-Type", "application/json").send(ok).expect(404);
  });

  it("answers 400 for malformed JSON, without echoing it", async () => {
    const res = await http().post("/v1/health").set("Content-Type", "application/json").send('{"a":').expect(400);
    expect(res.body).toEqual({ error: { code: "VALIDATION", message: "Request body must be JSON.", requestId: res.headers["x-request-id"] } });
  });
});

describe("shutdown", () => {
  it("closes connections when the app stops", async () => {
    const other = await createApp({ nodeEnv: "test", corsOrigins: [ALLOWED] }, { probes: [], shutdown: [async () => void (closed = true)] });
    await other.init();
    await other.close();
    expect(closed).toBe(true);
  });
});
