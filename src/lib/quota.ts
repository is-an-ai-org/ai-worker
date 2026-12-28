import { and, eq, sql } from "drizzle-orm";
import { aiGlobalUsage, aiUsage } from "../../drizzle/schema";
import type { Database } from "../db";
import type { Bindings } from "../env";
import { getConfig } from "./config";
import { AppError } from "./errors";

export interface QuotaInfo {
  used: number;
  limit: number;
  remaining: number;
  resetAt: string;
}

export type QuotaReservation =
  | { allowed: true; quota: QuotaInfo }
  | { allowed: false; reason: "user_limit" | "global_limit"; quota: QuotaInfo };

/** Current UTC day as YYYY-MM-DD. */
export function utcDateKey(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/** ISO timestamp of the next UTC midnight (when daily counters reset). */
export function nextResetAt(now: Date = new Date()): string {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1),
  ).toISOString();
}

/** Reads the caller's quota for the current UTC day. Never creates rows. */
export async function getQuota(
  db: Database,
  env: Bindings,
  ownerId: string,
  now: Date = new Date(),
): Promise<QuotaInfo> {
  const date = utcDateKey(now);
  const limit = getConfig(env).dailyMsgLimit;

  const row = await db
    .select({ count: aiUsage.count })
    .from(aiUsage)
    .where(and(eq(aiUsage.ownerId, ownerId), eq(aiUsage.dateUtc, date)))
    .get();

  const used = row?.count ?? 0;
  return {
    used,
    limit,
    remaining: Math.max(0, limit - used),
    resetAt: nextResetAt(now),
  };
}

/**
 * Atomically consumes one message from both the per-user daily limit and the
 * global daily cap using conditional SQLite UPSERTs.
 *
 * - There is NO per-minute burst limit.
 * - Global slot is reserved first (conditional UPSERT; returns no row at cap).
 * - User slot is reserved second (conditional UPSERT; returns no row at limit).
 * - If the user slot cannot be reserved, the reserved global slot is released.
 *   Each counter is therefore never observed above its bound.
 */
export async function consumeMessageQuota(
  db: Database,
  env: Bindings,
  ownerId: string,
  now: Date = new Date(),
): Promise<QuotaReservation> {
  const config = getConfig(env);
  const date = utcDateKey(now);
  const limit = config.dailyMsgLimit;
  const cap = config.globalDailyMsgCap;

  const globalReserved = await db
    .insert(aiGlobalUsage)
    .values({ dateUtc: date, count: 1 })
    .onConflictDoUpdate({
      target: aiGlobalUsage.dateUtc,
      set: { count: sql`${aiGlobalUsage.count} + 1` },
      setWhere: sql`${aiGlobalUsage.count} < ${cap}`,
    })
    .returning({ count: aiGlobalUsage.count });

  if (globalReserved.length === 0) {
    return {
      allowed: false,
      reason: "global_limit",
      quota: await getQuota(db, env, ownerId, now),
    };
  }

  const userReserved = await db
    .insert(aiUsage)
    .values({ ownerId, dateUtc: date, count: 1 })
    .onConflictDoUpdate({
      target: [aiUsage.ownerId, aiUsage.dateUtc],
      set: { count: sql`${aiUsage.count} + 1` },
      setWhere: sql`${aiUsage.count} < ${limit}`,
    })
    .returning({ count: aiUsage.count });

  if (userReserved.length === 0) {
    // Release the global slot we just reserved.
    await db
      .update(aiGlobalUsage)
      .set({ count: sql`${aiGlobalUsage.count} - 1` })
      .where(and(eq(aiGlobalUsage.dateUtc, date), sql`${aiGlobalUsage.count} > 0`));

    return {
      allowed: false,
      reason: "user_limit",
      quota: await getQuota(db, env, ownerId, now),
    };
  }

  const used = userReserved[0].count;
  return {
    allowed: true,
    quota: {
      used,
      limit,
      remaining: Math.max(0, limit - used),
      resetAt: nextResetAt(now),
    },
  };
}

/**
 * Convenience wrapper for message routes: throws a clean 429 AppError when the
 * reservation is denied, otherwise returns the updated quota.
 */
export async function enforceMessageQuota(
  db: Database,
  env: Bindings,
  ownerId: string,
  now: Date = new Date(),
): Promise<QuotaInfo> {
  const reservation = await consumeMessageQuota(db, env, ownerId, now);
  if (!reservation.allowed) {
    if (reservation.reason === "global_limit") {
      throw new AppError(429, "global_daily_cap_reached", "Daily service capacity reached");
    }
    throw new AppError(429, "daily_limit_reached", "Daily message limit reached");
  }
  return reservation.quota;
}
