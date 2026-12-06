import { expect, test } from "bun:test";
import { PHASE_DEVELOPMENT_SERVER, PHASE_PRODUCTION_BUILD, PHASE_PRODUCTION_SERVER } from "next/constants";
import nextConfig from "../next.config";

/** The backend closes a request that has sent nothing for this long: `idleTimeout`
 *  in backend/src/index.ts, Bun's maximum. Its slowest routes, the skill scan and
 *  import, answer inside it. */
const BACKEND_IDLE_TIMEOUT_MS = 255_000;

test("the /api rewrite waits for every answer the backend can still give", () => {
  // `next dev`, `next start` and the standalone server (configured at build) proxy /api.
  for (const phase of [PHASE_DEVELOPMENT_SERVER, PHASE_PRODUCTION_SERVER, PHASE_PRODUCTION_BUILD]) {
    expect(nextConfig(phase).experimental?.proxyTimeout).toBeGreaterThan(BACKEND_IDLE_TIMEOUT_MS);
  }
});
