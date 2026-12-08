/**
 * Builds the HTTP application with the protections every route gets:
 * - Helmet security headers (a JSON API: nothing may be framed, run or loaded from its responses)
 * - CORS only for the origins listed in CORS_ORIGINS, with credentials (cookies, from Phase 3)
 * - cross-origin protection for state-changing requests (Fetch Metadata / Origin check)
 * - JSON bodies only, at most 100 KB
 * - every route under /v1
 */
import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import { VersioningType, type LogLevel } from "@nestjs/common";
import type { NestExpressApplication } from "@nestjs/platform-express";
import express, { type ErrorRequestHandler } from "express";
import helmet from "helmet";
import { AppModule, type AppDeps } from "./app.module";
import type { Env } from "./config/env";

export const BODY_LIMIT = "100kb";

export type AppConfig = Pick<Env, "nodeEnv" | "corsOrigins">;

/** Turns body-parser failures into short JSON errors instead of Express's HTML error page. */
const bodyErrors: ErrorRequestHandler = (err: { type?: string; status?: number }, _req, res, next) => {
  if (err?.type === "entity.too.large") {
    res.status(413).json({ statusCode: 413, message: `Request body is larger than ${BODY_LIMIT}.` });
  } else if (err?.type === "entity.parse.failed") {
    res.status(400).json({ statusCode: 400, message: "Request body is not valid JSON." });
  } else if (err?.type === "encoding.unsupported" || err?.type === "charset.unsupported") {
    res.status(415).json({ statusCode: 415, message: "Unsupported body encoding." });
  } else {
    next(err);
  }
};

export async function createApp(config: AppConfig, deps: AppDeps): Promise<NestExpressApplication> {
  const logger: LogLevel[] = config.nodeEnv === "production" ? ["log", "warn", "error"] : config.nodeEnv === "test" ? ["error"] : ["log", "warn", "error", "debug"];
  const app = await NestFactory.create<NestExpressApplication>(AppModule.register(deps), {
    bodyParser: false,
    logger,
    return503OnClosing: true,
  });

  app.disable("x-powered-by");
  app.use(
    helmet({
      contentSecurityPolicy: { useDefaults: false, directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
      // Our own subdomains (the web app) may embed files the API serves; other sites may not.
      crossOriginResourcePolicy: { policy: "same-site" },
    }),
  );

  const allowed = new Set(config.corsOrigins);
  app.enableCors({
    origin: (origin: string | undefined, done: (err: Error | null, allow?: boolean) => void) => done(null, !!origin && allowed.has(origin)),
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
    allowedHeaders: ["authorization", "content-type", "idempotency-key"],
    exposedHeaders: ["retry-after"],
    maxAge: 600,
  });
  app.enableCsrfProtection({ trustedOrigins: config.corsOrigins });

  app.use(express.json({ limit: BODY_LIMIT, strict: true, type: "application/json" }));
  app.use(bodyErrors);

  app.enableVersioning({ type: VersioningType.URI, defaultVersion: "1" });
  app.enableShutdownHooks();
  return app;
}
