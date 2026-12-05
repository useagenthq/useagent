const REPO_REF = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

/** Normalize an owner/name reference or a github.com repository URL. */
export function parsePublicRepoRef(input: string): string | null {
  const value = input.trim();
  if (!value) return null;
  const plainRepo = value.replace(/\.git$/, "");
  if (REPO_REF.test(plainRepo)) return plainRepo;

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

  const segments = url.pathname.split("/").slice(1);
  const owner = segments[0] ?? "";
  const name = (segments[1] ?? "").replace(/\.git$/, "");
  const repo = `${owner}/${name}`;
  return REPO_REF.test(repo) ? repo : null;
}
