import { z } from "zod";
import { sanitizeClientText } from "./sanitize";

/**
 * Application error with a client-safe code and message.
 *
 * NEVER wrap upstream/provider details in an AppError message: whatever is
 * here is returned to the client (after redaction).
 */
export class AppError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "AppError";
  }
}

export interface ClientError {
  status: number;
  code: string;
  message: string;
}

export function sanitizeErrorForClient(err: unknown): ClientError {
  if (err instanceof z.ZodError) {
    return { status: 400, code: "invalid_request", message: "Invalid request" };
  }
  if (err instanceof AppError) {
    return {
      status: err.status,
      code: sanitizeClientText(err.code) || "request_failed",
      message: sanitizeClientText(err.message) || "Request failed",
    };
  }
  return { status: 500, code: "internal_error", message: "Internal server error" };
}

export function errorBody(code: string, message: string) {
  return { error: { code, message } };
}

export function toErrorResponse(err: unknown): Response {
  const safe = sanitizeErrorForClient(err);
  if (safe.status >= 500) {
    // Log only a terse server-side message. Client gets a generic error.
    console.error(
      "[ai-worker] unhandled error:",
      err instanceof Error ? err.name : "unknown",
    );
  }
  return Response.json(errorBody(safe.code, safe.message), { status: safe.status });
}
