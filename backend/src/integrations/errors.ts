import type { Context } from "hono";
import type { AppEnv } from "../http";

/** A refusal the integration routes answer with its own status and code,
 *  instead of reading the status out of the message text. */
export class IntegrationServiceError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 503,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "IntegrationServiceError";
  }
}

/** The integration routes' answer to a failed call: a typed refusal keeps its
 *  status and code; any other error stays a 400 with its message, which the web
 *  client's connect poll reads as "not finished yet". */
export function integrationErrorResponse(c: Context<AppEnv>, error: unknown): Response {
  if (error instanceof IntegrationServiceError) {
    return c.json({ error: error.message, code: error.code }, error.status);
  }
  return c.json({ error: (error as Error).message }, 400);
}
