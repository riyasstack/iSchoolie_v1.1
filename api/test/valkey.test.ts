import { describe, expect, it } from "vitest";
import { createValkey } from "../src/infra/valkey";

describe("Valkey client", () => {
  it("handles connection errors itself instead of crashing or printing stack traces", async () => {
    // Nothing listens on port 1; connecting must fail quietly through the error listener.
    const client = createValkey("redis://default:Hy3nQ8wPz5Rt2Lm6@127.0.0.1:1");
    expect(client.listenerCount("error")).toBeGreaterThanOrEqual(1);
    await expect(client.connect()).rejects.toThrow();
    client.disconnect();
  });
});
