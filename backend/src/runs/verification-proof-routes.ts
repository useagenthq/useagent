import { Hono } from "hono";
import { listGitHubPublicationsForThread } from "../github/publication-repo";
import type { AppEnv } from "../http";
import { orgScope } from "../middleware/org";
import { getCustomerRunForOrg } from "./repo";

/** Thread-scoped verification proof route: returns durable verification proofs
 * attached to pull requests published from runs in `:id`'s thread. */
export const verificationProofRoutes = new Hono<AppEnv>();

verificationProofRoutes.use("*", orgScope);

verificationProofRoutes.get("/:id/verification-proofs", async (c) => {
  const orgId = c.get("orgId");
  const runId = c.req.param("id");
  const run = await getCustomerRunForOrg(orgId, runId);
  if (!run) return c.json({ error: "run not found" }, 404);
  const proofs = await listGitHubPublicationsForThread(orgId, run.threadId);
  return c.json({ proofs });
});
