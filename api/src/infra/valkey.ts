/**
 * Valkey connection (rate limits from Phase 3, Socket.IO from Phase 6). Valkey speaks the Redis
 * protocol, so the Redis client library works with it.
 */
import { Logger } from "@nestjs/common";
import { Redis } from "ioredis";
import type { Probe } from "./probes";

const log = new Logger("valkey");

export function createValkey(valkeyUrl: string): Redis {
  const client = new Redis(valkeyUrl, {
    lazyConnect: true,
    connectTimeout: 5_000,
    // Fail fast while Valkey is down instead of queueing commands without limit.
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    connectionName: "ischoolie-api",
  });
  // Without a listener the client prints a stack trace for every failed reconnect attempt. Log one
  // short line per new problem instead (the client already removes passwords from its errors), and
  // one when the connection is back. /v1/health reports the state too.
  let lastProblem = "";
  client.on("error", (err: Error) => {
    if (err.message === lastProblem) return;
    lastProblem = err.message;
    log.warn(`connection problem: ${err.message}`);
  });
  client.on("ready", () => {
    if (lastProblem) log.log("connection restored");
    lastProblem = "";
  });
  return client;
}

export const valkeyProbe = (valkey: Redis): Probe => ({
  name: "valkey",
  check: async () => {
    const reply = await valkey.ping();
    if (reply !== "PONG") throw new Error("unexpected reply");
  },
});
