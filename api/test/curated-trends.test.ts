import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

describe("demo fixtures", () => {
  it("are an exact copy of the old app's seed fixtures (web/src/server/seed/fixtures.ts)", () => {
    const read = (path: string) => readFileSync(path, "utf8").replace(/\r\n/g, "\n");
    expect(read(join(__dirname, "..", "src", "demo", "fixtures.ts"))).toBe(read(join(__dirname, "..", "..", "web", "src", "server", "seed", "fixtures.ts")));
  });
});

describe("curated trends", () => {
  it("are the same list as the old app's", () => {
    const block = (path: string) => /export const CURATED_TRENDS[\s\S]*?\n\];/.exec(readFileSync(path, "utf8"))?.[0];
    const old = block(join(__dirname, "..", "..", "web", "src", "server", "seed", "fixtures.ts"));
    expect(old).toBeTruthy();
    expect(block(join(__dirname, "..", "src", "social", "curated-trends.ts"))).toBe(old);
  });
});
