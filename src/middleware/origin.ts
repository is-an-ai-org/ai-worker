import type { MiddlewareHandler } from "hono";
import type { AppType, Bindings } from "../env";
import { errorBody, toErrorResponse } from "../lib/errors";

const LOCAL_DEV_ORIGIN = "http://localhost:3000";

function getAllowedOrigins(env: Bindings): string[] {
  const origins: string[] = [];
  if (env.ALLOWED_ORIGIN) origins.push(normalizeOrigin(env.ALLOWED_ORIGIN));
  if (env.ENV_TYPE === "dev") origins.push(LOCAL_DEV_ORIGIN);
  return origins;
}

function normalizeOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, "");
}

function corsHeaders(origin: string): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function applyCors(headers: Headers, origin: string): void {
  for (const [key, value] of Object.entries(corsHeaders(origin))) {
    headers.set(key, value);
  }
}

/**
 * Strict Origin gate + CORS.
 *
 * - Every non-preflight request MUST carry an allowed Origin header, otherwise
 *   403 (no CORS headers are added for disallowed origins).
 * - OPTIONS preflight only succeeds for an allowed Origin and returns 204.
 * - Allowed origins: exactly ALLOWED_ORIGIN, plus http://localhost:3000 when
 *   ENV_TYPE === "dev".
 * - Any error thrown downstream is converted here so the response still gets
 *   CORS headers while remaining generic (no provider/stack/key leaks).
 */
export const originMiddleware: MiddlewareHandler<AppType> = async (c, next) => {
  const origin = c.req.header("Origin");
  const normalizedOrigin = origin ? normalizeOrigin(origin) : "";
  const allowed = normalizedOrigin !== "" && getAllowedOrigins(c.env).includes(normalizedOrigin);

  if (c.req.method === "OPTIONS") {
    if (!allowed) {
      return c.json(errorBody("forbidden_origin", "Forbidden"), 403);
    }
    return new Response(null, { status: 204, headers: corsHeaders(normalizedOrigin) });
  }

  if (!allowed) {
    return c.json(errorBody("forbidden_origin", "Forbidden"), 403);
  }

  try {
    await next();
  } catch (err) {
    const res = toErrorResponse(err);
    applyCors(res.headers, normalizedOrigin);
    return res;
  }

  applyCors(c.res.headers, normalizedOrigin);
};
