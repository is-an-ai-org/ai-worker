import type { MiddlewareHandler } from "hono";
import type { AppType } from "../env";
import { createDb } from "../db";

/** Attaches a Drizzle D1 client to the request context. */
export const initMiddleware: MiddlewareHandler<AppType> = async (c, next) => {
  c.set("db", createDb(c.env.DB));
  await next();
};
