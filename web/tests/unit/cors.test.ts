import { afterEach, describe, expect, it, vi } from "vitest";
import { isAppWebOrigin, preflight, withCors } from "@/server/api/cors";

const req = (origin?: string) => new Request("https://site.example/api/session", { headers: origin ? { origin } : {} });

describe("CORS for the Expo web app", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("allows only listed addresses, exactly", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("APP_WEB_ORIGINS", " https://ischoolie.expo.app/ , https://other.example");
    expect(isAppWebOrigin("https://ischoolie.expo.app")).toBe(true);
    expect(isAppWebOrigin("https://other.example")).toBe(true);
    for (const bad of ["https://evil.expo.app", "http://ischoolie.expo.app", "https://ischoolie.expo.app.evil.example", "http://localhost:8081", "null", "", null]) {
      expect(isAppWebOrigin(bad), String(bad)).toBe(false);
    }
  });

  it("allows the Expo dev server only outside production", () => {
    vi.stubEnv("APP_WEB_ORIGINS", "");
    vi.stubEnv("NODE_ENV", "development");
    expect(isAppWebOrigin("http://localhost:8081")).toBe(true);
    vi.stubEnv("NODE_ENV", "production");
    expect(isAppWebOrigin("http://localhost:8081")).toBe(false);
  });

  it("answers preflights and never allows cookies", () => {
    vi.stubEnv("APP_WEB_ORIGINS", "https://ischoolie.expo.app");
    const ok = preflight(req("https://ischoolie.expo.app"));
    expect(ok.status).toBe(204);
    expect(ok.headers.get("access-control-allow-origin")).toBe("https://ischoolie.expo.app");
    expect(ok.headers.get("access-control-allow-headers")).toContain("authorization");
    expect(ok.headers.get("access-control-allow-credentials")).toBeNull();
    expect(preflight(req("https://evil.example")).status).toBe(403);

    expect(withCors(req("https://ischoolie.expo.app"), new Response("{}")).headers.get("access-control-allow-origin")).toBe("https://ischoolie.expo.app");
    const other = withCors(req("https://evil.example"), new Response("{}"));
    expect(other.headers.get("access-control-allow-origin")).toBeNull();
    expect(other.headers.get("vary")).toContain("Origin");
  });
});
