import type { Bindings } from "../env";
import { AppError } from "./errors";

const OWNERSHIP_CACHE_TTL_SECONDS = 60;
const OWNERSHIP_FETCH_TIMEOUT_MS = 8000;

function cacheKey(userId: string): string {
  return `domains:${userId}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseNameList(payload: unknown): string[] | null {
  const items: unknown[] = Array.isArray(payload)
    ? payload
    : isRecord(payload) && Array.isArray(payload.domains)
      ? payload.domains
      : [];

  if (!Array.isArray(payload) && items.length === 0) return null;

  const names = new Set<string>();
  for (const item of items) {
    if (typeof item === "string" && item.length > 0) {
      names.add(item.toLowerCase());
    } else if (isRecord(item)) {
      const name = item.subdomainName ?? item.name;
      if (typeof name === "string" && name.length > 0) names.add(name.toLowerCase());
    }
  }
  return [...names];
}

async function fetchOwnedSubdomainsFromApi(env: Bindings, token: string): Promise<string[]> {
  const base = env.API_BASE_URL.replace(/\/+$/, "");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), OWNERSHIP_FETCH_TIMEOUT_MS);

  try {
    const res = await fetch(`${base}/v3/domain/my`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
      },
      signal: controller.signal,
    });

    if (res.status === 401 || res.status === 403) {
      throw new AppError(401, "unauthorized", "Unauthorized");
    }
    if (!res.ok) {
      throw new AppError(502, "ownership_check_failed", "Unable to verify domain ownership");
    }

    let payload: unknown;
    try {
      payload = await res.json();
    } catch {
      throw new AppError(502, "ownership_check_failed", "Unable to verify domain ownership");
    }

    return parseNameList(payload) ?? [];
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError(502, "ownership_check_failed", "Unable to verify domain ownership");
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Returns the lowercased subdomain names the user owns according to the main
 * API (`GET {API_BASE_URL}/v3/domain/my`), using the caller's Bearer token.
 * The result is cached in KV for 60 seconds per user.
 *
 * When `requiredSubdomain` is provided and missing from a valid cached list,
 * the cache is bypassed once and refreshed from the API so newly created
 * sites can be opened before the TTL expires.
 */
export async function fetchOwnedSubdomains(
  env: Bindings,
  userId: string,
  token: string,
  requiredSubdomain?: string,
): Promise<Set<string>> {
  const key = cacheKey(userId);
  const wanted = requiredSubdomain?.toLowerCase();

  try {
    const cached = await env.AI_CACHE.get(key);
    if (cached !== null) {
      const parsed: unknown = JSON.parse(cached);
      const names = parseNameList(parsed);
      if (names !== null && (!wanted || names.includes(wanted))) {
        return new Set(names);
      }
      // Cache miss for the requested subdomain (e.g. just created): fall
      // through to one fresh API fetch and update the cache below.
    }
  } catch {
    // Cache miss/unavailable/malformed: fall through to the API.
  }

  const names = await fetchOwnedSubdomainsFromApi(env, token);

  try {
    await env.AI_CACHE.put(key, JSON.stringify(names), {
      expirationTtl: OWNERSHIP_CACHE_TTL_SECONDS,
    });
  } catch {
    // Best-effort cache write.
  }

  return new Set(names);
}
