/**
 * What every ported service function receives instead of the old app's global `prisma`:
 * the request's transaction (row-level security set for this person, see db/tx.ts), the
 * request's context, and the rate limiter. One request, one transaction.
 */
import { Inject, Injectable } from "@nestjs/common";
import { DB } from "../app.tokens";
import type { Ctx } from "../auth/access";
import { RateLimiter } from "../auth/rate-limit";
import type { Db } from "../db/client";
import { withActor, type Lookups, type Tx } from "../db/tx";

export interface Scope {
  tx: Tx;
  ctx: Ctx;
  /** The old app's rateLimit(key, limit, windowSec, message): counted in Valkey now. */
  limit: (key: string, limit: number, windowSec: number, message?: string) => Promise<void>;
}

@Injectable()
export class Runner {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(RateLimiter) private readonly limiter: RateLimiter,
  ) {}

  run<T>(ctx: Ctx, work: (s: Scope) => Promise<T>, lookups?: Lookups): Promise<T> {
    return withActor(
      this.db,
      { workspaceId: ctx.workspace.id, userId: ctx.userId },
      (tx) => work({ tx, ctx, limit: (key, limit, windowSec, message) => this.limiter.hit(key, limit, windowSec, message) }),
      lookups,
    );
  }
}
