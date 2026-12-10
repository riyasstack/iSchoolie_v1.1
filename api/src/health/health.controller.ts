import { Controller, Get, Header, Inject, Res } from "@nestjs/common";
import type { Response } from "express";
import { PROBES, withTimeout, type Probe } from "../infra/probes";
import { Allow } from "../auth/access";
import { Raw } from "../common/envelope";

export type HealthReport = { status: "ok" | "error"; checks: Record<string, "ok" | "error"> };

const PROBE_TIMEOUT_MS = 2_000;

/**
 * GET /v1/health: is the API able to reach the database and Valkey? Answers 200 or 503 with
 * "ok"/"error" per dependency, and nothing else: no versions, settings or error details, which
 * stay in the server log.
 */
@Controller("health")
@Allow("public")
@Raw()
export class HealthController {
  constructor(@Inject(PROBES) private readonly probes: Probe[]) {}

  @Get()
  @Header("Cache-Control", "no-store")
  async check(@Res({ passthrough: true }) res: Response): Promise<HealthReport> {
    const results = await Promise.allSettled(this.probes.map((p) => withTimeout(p.check(), PROBE_TIMEOUT_MS)));
    const checks: HealthReport["checks"] = {};
    this.probes.forEach((p, i) => {
      checks[p.name] = results[i]?.status === "fulfilled" ? "ok" : "error";
    });
    const report: HealthReport = { status: Object.values(checks).every((c) => c === "ok") ? "ok" : "error", checks };
    if (report.status !== "ok") res.status(503);
    return report;
  }
}
