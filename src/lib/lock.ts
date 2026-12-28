import type { Bindings } from "../env";
import { AppError } from "./errors";

const STREAM_LOCK_TTL_SECONDS = 60;

export function streamLockKey(userId: string): string {
  return `stream_lock:${userId}`;
}

/**
 * Acquires the per-user stream lock (`stream_lock:<userId>`, 60s TTL).
 * Returns a release function that is safe to call more than once.
 * Throws 429 if another stream is already active for this user.
 */
export async function acquireStreamLock(
  env: Bindings,
  userId: string,
): Promise<() => Promise<void>> {
  const key = streamLockKey(userId);
  const existing = await env.AI_CACHE.get(key);
  if (existing !== null) {
    throw new AppError(429, "stream_in_progress", "A response is already in progress");
  }

  await env.AI_CACHE.put(key, String(Date.now()), {
    expirationTtl: STREAM_LOCK_TTL_SECONDS,
  });

  let released = false;
  return async () => {
    if (released) return;
    released = true;
    try {
      await env.AI_CACHE.delete(key);
    } catch {
      // TTL will expire the lock if delete fails.
    }
  };
}

/**
 * Executes `fn` while holding the per-user stream lock, always releasing it in
 * a finally block. Callers that return a streaming Response must instead use
 * acquireStreamLock and release inside the stream's finally block.
 */
export async function withStreamLock<T>(
  env: Bindings,
  userId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const release = await acquireStreamLock(env, userId);
  try {
    return await fn();
  } finally {
    await release();
  }
}
