/**
 * Errors the API returns on purpose: an HTTP status, a stable code the app can act on, and a
 * message people can read. Never the internals.
 */
import { HttpException } from "@nestjs/common";

export class ApiError extends HttpException {
  constructor(status: number, readonly code: string, message: string, extra: Record<string, unknown> = {}) {
    super({ statusCode: status, code, message, ...extra }, status);
  }
}

export const signInRequired = () => new ApiError(401, "SIGN_IN_REQUIRED", "Sign in to do that.");
export const sessionEnded = () => new ApiError(401, "SESSION_ENDED", "You've been signed out. Sign in again.");
export const forbidden = (code: string, message: string) => new ApiError(403, code, message);
export const invalid = (message: string) => new ApiError(400, "INVALID", message);
export const conflict = (message: string) => new ApiError(409, "CONFLICT", message);
export const tooMany = (message: string, retryAfterSeconds: number) => new ApiError(429, "RATE_LIMITED", message, { retryAfterSeconds });
