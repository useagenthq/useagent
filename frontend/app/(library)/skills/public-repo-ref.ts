const REPO_REF = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

export interface PublicSkillRef {
  repo: string;
  /** Segments after /tree/ or /blob/, including the possibly slash-delimited ref. */
  linkedPath: string[] | null;
}

interface PublicRepoBase {
  repo: string;
  segments: string[] | null;
}

function parsePublicRepoBase(input: string, decodeSegments: boolean): PublicRepoBase | null {
  const value = input.trim();
  if (!value) return null;
  const plainRepo = value.replace(/\.git$/, "");
  if (REPO_REF.test(plainRepo)) return { repo: plainRepo, segments: null };

  const urlValue = /^(?:www\.)?github\.com\//i.test(value) ? `https://${value}` : value;
  let url: URL;
  try {
    url = new URL(urlValue);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.host !== "github.com" && url.host !== "www.github.com") return null;
  if (url.username || url.password) return null;

  let segments = url.pathname.split("/").slice(1);
  if (decodeSegments) {
    try {
      segments = segments.filter(Boolean).map(decodeURIComponent);
    } catch {
      return null;
    }
  }
  const owner = segments[0] ?? "";
  const name = (segments[1] ?? "").replace(/\.git$/, "");
  const repo = `${owner}/${name}`;
  return REPO_REF.test(repo) ? { repo, segments } : null;
}

/** Normalize an owner/name reference or a github.com repository URL. */
export function parsePublicRepoRef(input: string): string | null {
  return parsePublicRepoBase(input, false)?.repo ?? null;
}

/** Normalize a repository or skill-folder link used by the public /use route. */
export function parsePublicSkillRef(input: string): PublicSkillRef | null {
  const parsed = parsePublicRepoBase(input, true);
  if (!parsed) return null;
  const { repo, segments } = parsed;
  if (!segments) return { repo, linkedPath: null };
  if (segments.length === 2) return { repo, linkedPath: null };

  const view = segments[2];
  if ((view !== "tree" && view !== "blob") || !segments[3]) return null;
  const linkedPath = segments.slice(3);
  if (view === "blob") linkedPath.pop();
  return { repo, linkedPath };
}
