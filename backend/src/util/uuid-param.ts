import type { MiddlewareHandler } from "hono";
import type { AppEnv } from "../http";
import { isUuid } from "./uuid";

/** Reject a malformed UUID route parameter before a handler reaches Postgres. */
export function uuidParam(
  name: string,
  body: Record<string, unknown>,
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (!isUuid(c.req.param(name))) return c.json(body, 404);
    await next();
  };
}
