/**
 * The response format, identical to the old API's (web/src/server/api/http.ts):
 *
 *   success  200 { "data": … }                      Cache-Control: private, no-store
 *   failure  4xx/5xx { "error": { code, message, details, requestId } }
 *
 * Every response carries X-Request-Id; failures with a wait time carry Retry-After. Unexpected
 * errors are logged with the request id and answered with a plain INTERNAL error.
 */
import {
  type ArgumentsHost,
  type CallHandler,
  Catch,
  type ExceptionFilter,
  type ExecutionContext,
  HttpException,
  Injectable,
  Logger,
  type NestInterceptor,
  SetMetadata,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import type { NextFunction, Request, Response } from "express";
import { randomUUID } from "node:crypto";
import { map, type Observable } from "rxjs";
import { ZodError } from "zod";
import { ApiError, type ErrorCode } from "./api-error";

/** Routes that answer in their own format (the health check, redirects). */
export const RAW = "isc:raw";
export const Raw = () => SetMetadata(RAW, true);

/** Gives every request an id (logs and responses). */
export function requestId(req: Request, res: Response, next: NextFunction) {
  const id = randomUUID();
  (req as Request & { requestId?: string }).requestId = id;
  res.setHeader("X-Request-Id", id);
  next();
}

@Injectable()
export class EnvelopeInterceptor implements NestInterceptor {
  constructor(private readonly reflector: Reflector) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const raw = this.reflector.getAllAndOverride<boolean>(RAW, [context.getHandler(), context.getClass()]);
    if (raw) return next.handle();
    const res = context.switchToHttp().getResponse<Response>();
    return next.handle().pipe(
      map((data) => {
        if (!res.headersSent) {
          res.setHeader("Cache-Control", "private, no-store");
          // The old API answered every success with 200, POST included.
          if (res.statusCode === 201) res.status(200);
        }
        return { data: data ?? null };
      }),
    );
  }
}

/** Unique-constraint violations become CONFLICT, as in the old API. */
function isUniqueViolation(e: unknown): boolean {
  for (let x = e as { code?: string; cause?: unknown } | undefined, i = 0; x && i < 5; x = x.cause as typeof x, i++) {
    if (x.code === "23505") return true;
  }
  return false;
}

/** Errors Nest or Express raise themselves, in the old API's terms. */
function fromHttpException(e: HttpException): ApiError {
  const status = e.getStatus();
  const body = e.getResponse() as { message?: unknown; issues?: Array<{ path: string; message: string }> } | string;
  const text = typeof body === "string" ? body : typeof body?.message === "string" ? body.message : e.message;
  if (status === 404) return new ApiError("NOT_FOUND", "Unknown API route.");
  // Multer's limit on uploads: the old API's wording.
  if (status === 413) return new ApiError("PAYLOAD_TOO_LARGE", text === "File too large" ? "Files must be 40 MB or smaller." : text);
  if (status === 415) return new ApiError("UNSUPPORTED_MEDIA", text);
  if (status === 429) return new ApiError("RATE_LIMITED", text);
  if (status === 401) return new ApiError("SESSION_REQUIRED", text);
  if (status === 403) return new ApiError(/cross-origin|csrf/i.test(text) ? "CSRF" : "FORBIDDEN", /cross-origin|csrf/i.test(text) ? "Cross-site request rejected." : text);
  if (status === 503) return new ApiError("SERVICE_UNAVAILABLE", text);
  if (status >= 500) return new ApiError("INTERNAL", "Something went wrong. Try again.");
  return new ApiError("VALIDATION", text);
}

@Catch()
export class ErrorFilter implements ExceptionFilter {
  private readonly log = new Logger("api");

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const req = ctx.getRequest<Request & { requestId?: string }>();
    const res = ctx.getResponse<Response>();
    const requestId = req.requestId ?? randomUUID();

    let err: ApiError;
    if (exception instanceof ApiError) err = exception;
    else if (exception instanceof ZodError) {
      err = new ApiError(
        "VALIDATION",
        exception.issues[0]?.message ?? "Invalid request.",
        exception.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
      );
    } else if (isUniqueViolation(exception)) err = new ApiError("CONFLICT", "That already exists.");
    else if (exception instanceof HttpException) err = fromHttpException(exception);
    else {
      err = new ApiError("INTERNAL", "Something went wrong. Try again.");
      const e = exception instanceof Error ? exception : new Error(String(exception));
      this.log.error(`unhandled ${req.method} ${req.path} [${requestId}]: ${e.name}: ${e.message}`, e.stack?.split("\n").slice(0, 6).join(" | "));
    }

    if (res.headersSent) return;
    res.setHeader("X-Request-Id", requestId);
    res.setHeader("Cache-Control", "private, no-store");
    const retry = (err.details as { retryAfterSec?: number } | undefined)?.retryAfterSec;
    if (err.code === ("RATE_LIMITED" satisfies ErrorCode) && retry) res.setHeader("Retry-After", String(retry));
    res.status(err.getStatus()).json({ error: { code: err.code, message: err.message, details: err.details, requestId } });
  }
}
