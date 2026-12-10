/**
 * Errors the API returns on purpose. Same codes, statuses and body as the old API
 * (web/src/server/api/errors.ts), so the apps handle both alike:
 *
 *   { "error": { "code": "NOT_FOUND", "message": "…", "details": …, "requestId": "…" } }
 *
 * Codes added by the new API (age and consent stages, sign-in) are at the end of the table.
 * Never the internals.
 */
import { HttpException } from "@nestjs/common";

const STATUS = {
  VALIDATION: 400,
  NOT_FOUND: 404,
  FORBIDDEN: 403,
  CONFLICT: 409,
  RATE_LIMITED: 429,
  SESSION_REQUIRED: 401,
  SESSION_EXPIRED: 401,
  AUTH_NOT_CONFIGURED: 503,
  SIGN_UP_REQUIRED: 401,
  ONBOARDING_REQUIRED: 403,
  CSRF: 403,
  PAYLOAD_TOO_LARGE: 413,
  UNSUPPORTED_MEDIA: 415,
  BLOCKED: 403,
  PROTECTED: 403,
  GONE: 410,
  INTERNAL: 500,
  // New API only
  AGE_REQUIRED: 403,
  UNDER_MINIMUM_AGE: 403,
  GUARDIAN_CONSENT_REQUIRED: 403,
  ACCOUNT_SUSPENDED: 403,
  EMAIL_NOT_VERIFIED: 403,
  ADULT_REQUIRED: 403,
  INVALID_CODE: 400,
  NOT_ALLOWED: 403,
  SERVICE_UNAVAILABLE: 503,
} as const;

export type ErrorCode = keyof typeof STATUS;

export class ApiError extends HttpException {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details?: unknown,
  ) {
    super(message, STATUS[code]);
  }
}

// Same helpers and wording as the old API.
export const notFound = (what = "That page") => new ApiError("NOT_FOUND", `${what} doesn’t exist.`);
export const invalid = (message: string, details?: unknown) => new ApiError("VALIDATION", message, details);
export const conflict = (message: string) => new ApiError("CONFLICT", message);
export const tooMany = (message: string, retryAfterSec: number) => new ApiError("RATE_LIMITED", message, { retryAfterSec });
export const signInRequired = () => new ApiError("SIGN_UP_REQUIRED", "Sign up or log in to do that.");
export const sessionEnded = () => new ApiError("SESSION_EXPIRED", "You've been signed out. Sign in again.");

/** forbidden("msg") as in the old API, or forbidden(code, "msg") for the new stage codes. */
export function forbidden(codeOrMessage?: string, message?: string): ApiError {
  if (message === undefined) return new ApiError("FORBIDDEN", codeOrMessage ?? "You can’t do that.");
  return new ApiError(codeOrMessage as ErrorCode, message);
}
