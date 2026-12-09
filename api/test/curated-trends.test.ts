import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

describe("curated trends", () => {
  it("are the same list as the old app's", () => {
    const block = (path: string) => /export const CURATED_TRENDS[\s\S]*?\n\];/.exec(readFileSync(path, "utf8"))?.[0];
    const old = block(join(__dirname, "..", "..", "web", "src", "server", "seed", "fixtures.ts"));
    expect(old).toBeTruthy();
    expect(block(join(__dirname, "..", "src", "social", "curated-trends.ts"))).toBe(old);
  });
});
