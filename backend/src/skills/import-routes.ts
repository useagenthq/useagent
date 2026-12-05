import { Hono } from "hono";
import { DiscoveryError, parseRepoRef, publicRepoFullName } from "../github/discovery";
import {
  isGithubConnectionForbiddenError,
  resolveGithubRepositoryAccess,
  type GithubRepositoryAccess,
} from "../github/auth";
import { isKnownRepo } from "../github/repos";
import type { AppEnv } from "../http";
import { orgScope } from "../middleware/org";
import { errorMessage } from "../util/error-message";
import { importSkills, scanSkillCandidates } from "./import";

// ---------------------------------------------------------------------------
// GitHub skill import routes ("import Skills from a repo"). Mounted
// at /api/skills/import, org-scoped like the rest of the skills surface. The
// GitHub credential stays server-side; a bad ref / unconfigured backend is a 400
// (client's problem) and a GitHub failure is a 502 (upstream), so the caller can
// tell "you asked wrong" from "GitHub is down". A repository is accepted when it
// is in the org's listing or GitHub says it is public; anything else is a 403.
// ---------------------------------------------------------------------------

export const skillImportRoutes = new Hono<AppEnv>();

skillImportRoutes.use("*", orgScope);

/** A bad ref / unconfigured backend is the caller's problem (400); a GitHub
 *  failure is upstream (502). */
function discoveryErrorStatus(e: DiscoveryError): 400 | 502 {
  return e.kind === "upstream" ? 502 : 400;
}

export function publicReadAccess(access: GithubRepositoryAccess): GithubRepositoryAccess {
  return { ...access, token: null };
}

export async function resolveUnlistedImportAccess(
  repo: string,
  orgId: string,
  resolveAccess: (orgId: string) => Promise<GithubRepositoryAccess> =
    resolveGithubRepositoryAccess,
  resolvePublicRepo: (
    repo: string,
    access: GithubRepositoryAccess,
  ) => Promise<string | null> = publicRepoFullName,
): Promise<{ access: GithubRepositoryAccess; repo: string } | null> {
  let access: GithubRepositoryAccess;
  try {
    access = await resolveAccess(orgId);
  } catch (error) {
    if (isGithubConnectionForbiddenError(error)) return null;
    throw new DiscoveryError(
      `GitHub credentials could not be resolved: ${errorMessage(error)}`,
      "upstream",
    );
  }
  const anonymousAccess = publicReadAccess(access);
  const canonicalRepo = await resolvePublicRepo(repo, anonymousAccess);
  return canonicalRepo ? { access: anonymousAccess, repo: canonicalRepo } : null;
}

/** Resolve the request's one org-scoped credential and admit either a listed
 * repository or an unlisted repository GitHub confirms is public. */
async function resolveImportAccess(
  repo: string,
  orgId: string,
): Promise<{ access: GithubRepositoryAccess; repo: string } | null> {
  const known = await isKnownRepo(repo, orgId);
  if (known) return { access: await resolveGithubRepositoryAccess(orgId), repo };

  return resolveUnlistedImportAccess(repo, orgId);
}

// GET /api/skills/import/scan?repo=owner/name — the SKILL.md files the repo
// offers, each tagged with whether this org already imported it.
skillImportRoutes.get("/scan", async (c) => {
  const repo = c.req.query("repo")?.trim() ?? "";
  if (!parseRepoRef(repo)) {
    return c.json({ error: "repo query param must be owner/name" }, 400);
  }
  try {
    const resolved = await resolveImportAccess(repo, c.get("orgId"));
    if (!resolved) {
      return c.json({ error: "repository is not available to this organization" }, 403);
    }
    return c.json(await scanSkillCandidates(c.get("orgId"), resolved.repo, resolved.access));
  } catch (e) {
    if (e instanceof DiscoveryError) return c.json({ error: e.message }, discoveryErrorStatus(e));
    throw e;
  }
});

// POST /api/skills/import { repo, paths[] } — fetch each path at the repo's
// current HEAD and create/update the corresponding org skill (unchanged is a
// no-op). Returns a per-path outcome.
skillImportRoutes.post("/", async (c) => {
  let body: Record<string, unknown>;
  try {
    body = (await c.req.json()) as Record<string, unknown>;
  } catch {
    return c.json({ error: "invalid JSON body" }, 400);
  }

  const repo = typeof body.repo === "string" ? body.repo.trim() : "";
  if (!parseRepoRef(repo)) {
    return c.json({ error: "repo must be owner/name" }, 400);
  }
  const paths = Array.isArray(body.paths)
    ? body.paths.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
    : [];
  if (paths.length === 0) {
    return c.json({ error: "paths must be a non-empty array of file paths" }, 400);
  }
  let resolved: { access: GithubRepositoryAccess; repo: string } | null;
  try {
    resolved = await resolveImportAccess(repo, c.get("orgId"));
  } catch (e) {
    if (e instanceof DiscoveryError) return c.json({ error: e.message }, discoveryErrorStatus(e));
    throw e;
  }
  if (!resolved) {
    return c.json({ error: "repository is not available to this organization" }, 403);
  }

  try {
    return c.json(await importSkills(c.get("orgId"), resolved.repo, paths, resolved.access));
  } catch (e) {
    if (e instanceof DiscoveryError) return c.json({ error: e.message }, discoveryErrorStatus(e));
    throw e;
  }
});
