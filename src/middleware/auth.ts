import { createLocalJWKSet, jwtVerify, type JSONWebKeySet } from "jose";
import type { MiddlewareHandler } from "hono";
import type { AppType, Bindings } from "../env";
import { errorBody } from "../lib/errors";

const JWKS_CACHE_KEY = "jwks:v1";
const JWKS_TTL_SECONDS = 3600;
const JWKS_TTL_MS = JWKS_TTL_SECONDS * 1000;
const JWKS_FETCH_TIMEOUT_MS = 5000;

type LocalKeySet = ReturnType<typeof createLocalJWKSet>;

interface MemoryCacheEntry {
  url: string;
  expiresAt: number;
  keySet: LocalKeySet;
}

/** Fallback in-memory cache, used when KV is unavailable or empty. */
let memoryCache: MemoryCacheEntry | null = null;

function isJwks(value: unknown): value is JSONWebKeySet {
  if (typeof value !== "object" || value === null) return false;
  const keys = (value as { keys?: unknown }).keys;
  return Array.isArray(keys) && keys.length > 0;
}

async function fetchJwks(url: string): Promise<JSONWebKeySet> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), JWKS_FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error("jwks_fetch_failed");
    const data: unknown = await res.json();
    if (!isJwks(data)) throw new Error("jwks_invalid");
    return data;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Resolve the JWKS key set with a 3600s TTL, cached in KV under "jwks:v1"
 * with an in-memory fallback. Throws on fetch failure (caller maps to 401).
 */
export async function getJwksKeySet(env: Bindings): Promise<LocalKeySet> {
  try {
    const cached = await env.AI_CACHE.get(JWKS_CACHE_KEY);
    if (cached) {
      const parsed: unknown = JSON.parse(cached);
      if (isJwks(parsed)) return createLocalJWKSet(parsed);
    }
  } catch {
    // KV miss/error or malformed cache entry: fall back below.
  }

  const now = Date.now();
  if (memoryCache && memoryCache.url === env.JWKS_URL && memoryCache.expiresAt > now) {
    return memoryCache.keySet;
  }

  const jwks = await fetchJwks(env.JWKS_URL);
  const keySet = createLocalJWKSet(jwks);
  memoryCache = { url: env.JWKS_URL, expiresAt: now + JWKS_TTL_MS, keySet };

  try {
    await env.AI_CACHE.put(JWKS_CACHE_KEY, JSON.stringify(jwks), {
      expirationTtl: JWKS_TTL_SECONDS,
    });
  } catch {
    // Best-effort cache write; verification can proceed with the key set.
  }

  return keySet;
}

function parseBearerToken(header: string | undefined): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match ? match[1] : null;
}

/**
 * Verifies an RS256 Bearer JWT against the JWKS and sets `user` and
 * `authToken` on the context. Any failure returns a generic 401.
 */
export const authMiddleware: MiddlewareHandler<AppType> = async (c, next) => {
  const token = parseBearerToken(c.req.header("Authorization"));
  if (!token) {
    return c.json(errorBody("unauthorized", "Unauthorized"), 401);
  }

  try {
    const keySet = await getJwksKeySet(c.env);
    const { payload } = await jwtVerify(token, keySet, { algorithms: ["RS256"] });
    if (typeof payload.sub !== "string" || payload.sub.length === 0) {
      return c.json(errorBody("unauthorized", "Unauthorized"), 401);
    }
    c.set("user", {
      userId: payload.sub,
      name: typeof payload.name === "string" ? payload.name : "",
    });
    c.set("authToken", token);
  } catch {
    return c.json(errorBody("unauthorized", "Unauthorized"), 401);
  }

  await next();
};
