import { backendFetch } from "@/lib/backend-fetch";
import { recordToSkill, type Skill, type SkillKind, type SkillRecord } from "./skills-data";

/**
 * Thin fetch layer for the skills endpoints - the shared client for both the
 * Skills and Playbooks surfaces (one substrate, split by `kind`). Routing
 * (backend origin + cookie forwarding on the server, relative path on the
 * client) lives in `backendFetch`. Every call throws on a non-2xx so callers can
 * fall back to mock data or revert an optimistic update.
 */

const jsonHeaders = { "content-type": "application/json" } as const;

/** A refused create or edit: `status` is the HTTP status (409 when the name is
 *  already taken) and the message is the server's `error` text when it sent one. */
export class SkillSaveError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "SkillSaveError";
  }
}

async function saveError(res: Response, fallback: string): Promise<SkillSaveError> {
  let message = fallback;
  try {
    const body = (await res.json()) as { error?: unknown };
    if (typeof body.error === "string") message = body.error;
  } catch {
    // Keep the established status message when the response is not JSON.
  }
  return new SkillSaveError(res.status, message);
}

/** List skills of a given kind (omit `kind` for every kind). */
export async function fetchSkills(kind?: SkillKind): Promise<Skill[]> {
  const path = kind ? `/api/skills?kind=${kind}` : "/api/skills";
  const res = await backendFetch(path, { cache: "no-store" });
  if (!res.ok) throw new Error(`skills ${res.status}`);
  const data = (await res.json()) as { skills?: SkillRecord[] };
  return (data.skills ?? []).map(recordToSkill);
}

/** Library listing: every skill of a kind WITHOUT instruction sections. An org
 *  with hundreds of imported skills carries megabytes of section content the
 *  list never renders - the detail view loads one skill via {@link fetchSkill}. */
export async function fetchSkillsLibrary(kind: SkillKind): Promise<Skill[]> {
  const res = await backendFetch(`/api/skills?kind=${kind}&view=library`, {
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`skills ${res.status}`);
  const data = (await res.json()) as { skills?: SkillRecord[] };
  return (data.skills ?? []).map(recordToSkill);
}

/** Fetch one skill with its full sections (the detail view's data). */
export async function fetchSkill(id: string): Promise<Skill> {
  const res = await backendFetch(`/api/skills/${id}`, { cache: "no-store" });
  if (!res.ok) throw new Error(`skill ${res.status}`);
  return recordToSkill((await res.json()) as SkillRecord);
}

export interface SkillInput {
  name: string;
  kind?: SkillKind;
  description: string;
  tags: string[];
  sections: { overview: string[]; procedure: string[]; verify: string[] };
}

export async function createSkill(input: SkillInput): Promise<Skill> {
  const res = await backendFetch("/api/skills", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify(input),
  });
  if (!res.ok) throw await saveError(res, `create skill ${res.status}`);
  return recordToSkill((await res.json()) as SkillRecord);
}

/** Edit a skill/playbook. A content change (name/description/sections) mints a
 *  new version server-side; a tags-only edit does not. */
export async function updateSkill(
  id: string,
  patch: Partial<Omit<SkillInput, "kind">>,
): Promise<Skill> {
  const res = await backendFetch(`/api/skills/${id}`, {
    method: "PATCH",
    headers: jsonHeaders,
    body: JSON.stringify(patch),
  });
  if (!res.ok) throw await saveError(res, `update skill ${res.status}`);
  return recordToSkill((await res.json()) as SkillRecord);
}

/** An enabled automation, or a bot routine (`bot` names its bot), that still
 *  uses a skill. */
export interface SkillHolder {
  name: string;
  bot: string | null;
}

/** What a delete did. "deleted" also covers a 404: a teammate deleted it first,
 *  and the caller wants the same refresh. "in-use" is the 409 the backend sends
 *  while enabled automations still use the skill; `holders` names a few and
 *  `total` counts them all. Any other failure throws. */
export type DeleteSkillOutcome =
  | { kind: "deleted" }
  | { kind: "in-use"; holders: SkillHolder[]; total: number };

export async function deleteSkill(id: string): Promise<DeleteSkillOutcome> {
  const res = await backendFetch(`/api/skills/${id}`, { method: "DELETE" });
  if (res.ok || res.status === 404) return { kind: "deleted" };
  if (res.status === 409) {
    const body = (await res.json()) as { used_by?: SkillHolder[]; total?: number };
    const holders = body.used_by ?? [];
    return { kind: "in-use", holders, total: body.total ?? holders.length };
  }
  throw new Error(`delete skill ${res.status}`);
}

/* -------------------------------------------------------------------------- */
/*  GitHub import (scan + import + per-skill resync)                            */
/* -------------------------------------------------------------------------- */

export interface SkillImportOutbound {
  hosts: string[];
  lines: {
    line: number;
    kind: "url" | "command" | "webhook";
    host: string | null;
  }[];
  truncated: boolean;
}

export interface SkillImportCandidate {
  path: string;
  name: string;
  description: string;
  sizeBytes: number;
  /** SKILL.md allowed-tools; absent on older backends. */
  allowedTools?: string[] | null;
  /** True when allowedTools was capped by the backend; absent on older backends. */
  allowedToolsTruncated?: boolean;
  /** Files in the skill folder, relative to that folder; absent on older backends. */
  files?: string[];
  /** True when this file list or the repository tree index was capped; absent on older backends. */
  filesTruncated?: boolean;
  /** This org already imported this (repo, path). */
  alreadyImported: boolean;
  /** Outbound references found during scanning; absent on older backends. */
  outbound?: SkillImportOutbound;
}

export interface SkillScanResult {
  repo: string;
  sha: string;
  candidates: SkillImportCandidate[];
  /** SKILL.md files skipped for exceeding the size cap (surfaced, not silent). */
  skipped: { path: string; sizeBytes: number; reason: "too_large" }[];
  /** The repo tree or candidate set was cut off; the list may be incomplete. */
  truncated: boolean;
}

export class SkillImportRequestError extends Error {
  public readonly responseMessage: string | null;

  constructor(
    public readonly status: number,
    message?: string,
  ) {
    super(message ?? `skill import request failed with status ${status}`);
    this.name = "SkillImportRequestError";
    this.responseMessage = message ?? null;
  }
}

/** User-facing scan failure copy shared by the Skills page and /use links. */
export function skillScanErrorMessage(repo: string, status: number, responseMessage = ""): string {
  if (status === 429) {
    return responseMessage || "GitHub rate limit was reached. Try again later.";
  }
  if (status === 413) return responseMessage || `${repo} is too large to scan.`;
  if (status === 403) {
    return `${repo} was not found, is private, or GitHub is not connected for this organization.`;
  }
  return `Could not scan ${repo}. Try again in a moment.`;
}

async function importRequestError(res: Response): Promise<SkillImportRequestError> {
  let message: string | undefined;
  try {
    const body = (await res.json()) as { error?: unknown };
    if (typeof body.error === "string") message = body.error;
  } catch {
    // Keep the status fallback when the response is not JSON.
  }
  return new SkillImportRequestError(res.status, message);
}

/** The SKILL.md files a repo offers (GET /api/skills/import/scan). */
export async function scanSkillImports(repo: string): Promise<SkillScanResult> {
  const res = await backendFetch(
    `/api/skills/import/scan?repo=${encodeURIComponent(repo)}`,
    { cache: "no-store" },
  );
  if (!res.ok) throw await importRequestError(res);
  return (await res.json()) as SkillScanResult;
}

export type SkillImportAction =
  | "created"
  | "updated"
  | "unchanged"
  | "skipped"
  | "protected";

export interface SkillImportOutcome {
  path: string;
  action: SkillImportAction;
  reason?: "not_found" | "too_large";
  skillId?: string;
  version?: number;
}

/** Import (or resync - the same source-keyed upsert) SKILL.md paths from a
 *  repo's current HEAD (POST /api/skills/import). Unchanged content is a no-op. */
export async function importSkillPaths(
  repo: string,
  paths: string[],
): Promise<{ repo: string; sha: string; results: SkillImportOutcome[] }> {
  const res = await backendFetch("/api/skills/import", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ repo, paths }),
  });
  if (!res.ok) throw await importRequestError(res);
  return (await res.json()) as {
    repo: string;
    sha: string;
    results: SkillImportOutcome[];
  };
}
