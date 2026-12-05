import { Hono } from "hono";
import {
  isGithubConnectionForbiddenError,
  resolveGithubRepositoryAccess,
  type GithubRepositoryAccess,
} from "../github/auth";
import {
  DiscoveryError,
  MAX_PUBLIC_SCAN_REPO_KB,
  type PublicRepoInfo,
  parseRepoRef,
  publicRepoInfo,
} from "../github/discovery";
import { getKnownRepo, repoNumericId } from "../github/repos";
import type { AppEnv } from "../http";
import { orgScope } from "../middleware/org";
import { errorMessage } from "../util/error-message";
import { importSkills, scanSkillCandidates } from "./import";
import { listImportedPaths } from "./import-repo";

// ---------------------------------------------------------------------------
// GitHub skill import routes ("import Skills from a repo"). Mounted
// at /api/skills/import, org-scoped like the rest of the skills surface. The
// GitHub credential stays server-side. A bad ref / unconfigured backend is a
// 400, GitHub rate limits are 429, oversized scans and imports over their caps
// are 413, and other GitHub failures are 502. A repository is accepted when it
// is in the org's listing or GitHub says it is public; anything else is a 403.
// ---------------------------------------------------------------------------

export const skillImportRoutes = new Hono<AppEnv>();

skillImportRoutes.use("*", orgScope);

/** Map discovery failures to the import API's explicit status codes. */
function discoveryErrorStatus(e: DiscoveryError): 400 | 413 | 429 | 502 {
  if (e.kind === "upstream") return 502;
  if (e.kind === "rate_limited") return 429;
  if (e.kind === "too_large") return 413;
  return 400;
}

export async function resolveUnlistedImportAccess(
  repo: string,
  orgId: string,
  resolveAccess: (orgId: string) => Promise<GithubRepositoryAccess> =
    resolveGithubRepositoryAccess,
  resolvePublicRepo: (
    repo: string,
    access: GithubRepositoryAccess,
  ) => Promise<PublicRepoInfo | null> = publicRepoInfo,
  enforceScanSizeLimit = false,
): Promise<{ access: GithubRepositoryAccess; repo: string; repoId: number } | null> {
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
  const publicRepo = await resolvePublicRepo(repo, access);
  if (!publicRepo) return null;
  if (enforceScanSizeLimit && publicRepo.sizeKb > MAX_PUBLIC_SCAN_REPO_KB) {
    const sizeMb = Math.ceil(publicRepo.sizeKb / 1024);
    throw new DiscoveryError(
      `${publicRepo.fullName} is too large to scan (${sizeMb} MB; the limit is ${MAX_PUBLIC_SCAN_REPO_KB / 1024} MB).`,
      "too_large",
    );
  }
  return { access, repo: publicRepo.fullName, repoId: publicRepo.id };
}

/** Resolve the request's one org-scoped credential and admit either a listed
 * repository or an unlisted repository GitHub confirms is public. */
async function resolveImportAccess(
  repo: string,
  orgId: string,
  enforceScanSizeLimit = false,
): Promise<{ access: GithubRepositoryAccess; repo: string; repoId: number | null } | null> {
  const known = await getKnownRepo(repo, orgId);
  if (known) {
    return {
      access: await resolveGithubRepositoryAccess(orgId),
      repo,
      repoId: repoNumericId(known),
    };
  }

  const resolved = await resolveUnlistedImportAccess(
    repo,
    orgId,
    resolveGithubRepositoryAccess,
    publicRepoInfo,
    enforceScanSizeLimit,
  );
  // GitHub's name keeps case variants together, but skills this org already
  // imported under the requested name stay keyed by it after a rename.
  if (resolved && resolved.repo !== repo && (await listImportedPaths(orgId, repo, null)).size > 0) {
    return { ...resolved, repo };
  }
  return resolved;
}

// GET /api/skills/import/scan?repo=owner/name — the SKILL.md files the repo
// offers, each tagged with whether this org already imported it.
skillImportRoutes.get("/scan", async (c) => {
  const repo = c.req.query("repo")?.trim() ?? "";
  if (!parseRepoRef(repo)) {
    return c.json({ error: "repo query param must be owner/name" }, 400);
  }
  try {
    const resolved = await resolveImportAccess(repo, c.get("orgId"), true);
    if (!resolved) {
      return c.json({ error: "repository is not available to this organization" }, 403);
    }
    return c.json(
      await scanSkillCandidates(c.get("orgId"), resolved.repo, resolved.repoId, resolved.access),
    );
  } catch (e) {
    if (e instanceof DiscoveryError) return c.json({ error: e.message }, discoveryErrorStatus(e));
    throw e;
  }
});

// POST /api/skills/import { repo, paths[] } — fetch each path at the repo's
// current HEAD and create/update the corresponding org skill (unchanged is a
// no-op). Returns a per-path outcome.
skillImportRoutes.post("/", async (c) => {
  // The import deadline counts from here, so the access check counts too.
  const startedAt = Date.now();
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
  let resolved: {
    access: GithubRepositoryAccess;
    repo: string;
    repoId: number | null;
  } | null;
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
    return c.json(
      await importSkills(
        c.get("orgId"),
        resolved.repo,
        resolved.repoId,
        paths,
        resolved.access,
        startedAt,
      ),
    );
  } catch (e) {
    if (e instanceof DiscoveryError) return c.json({ error: e.message }, discoveryErrorStatus(e));
    throw e;
  }
});
