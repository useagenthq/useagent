import { parsePublicSkillRef } from "../../frontend/app/(library)/skills/public-repo-ref";

export const DEFAULT_USEAGENT_ORIGIN = "https://app.useagent.org";
export const USE_BADGE_IMAGE_URL =
  "https://raw.githubusercontent.com/useagenthq/useagent/main/docs-site/public/badges/use-in-useagent.svg";

type BadgeResult =
  | { ok: true; skillUrl: string; link: string; markdown: string; html: string }
  | { ok: false; field: "skill" | "origin"; message: string };

const SKILL_MESSAGE =
  "Enter a GitHub repository or folder link, like https://github.com/owner/repo.";
const ORIGIN_MESSAGE =
  "Enter the address of your UseAgent app, like https://app.useagent.org.";

function canonicalSkillUrl(input: string): string | null {
  const parsed = parsePublicSkillRef(input);
  if (!parsed) return null;
  const owner = parsed.repo.split("/", 1)[0];
  if (owner.toLowerCase() === "github.com" || owner.toLowerCase() === "www.github.com") {
    return null;
  }
  if (parsed.linkedPath === null) return `https://github.com/${parsed.repo}`;
  // "blob/<ref>" with no file names no folder that a tree link can carry, so it gets no badge.
  if (parsed.linkedPath.length === 0) return null;
  return `https://github.com/${parsed.repo}/tree/${parsed.linkedPath
    .map(encodeURIComponent)
    .join("/")}`;
}

function encodeMarkdownUrlValue(value: string): string {
  return encodeURIComponent(value).replace(/[()!'*]/g, (character) =>
    `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

// `new URL()` keeps characters such as `"` and `)` in a host, and either would end the
// HTML attribute or the Markdown link early, so a host is letters, digits, dots and hyphens.
const HOST_NAME = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;

function escapeHtmlAttribute(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function normalizedOrigin(input: string): string | null {
  if (!input.trim()) return DEFAULT_USEAGENT_ORIGIN;
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return null;
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    !HOST_NAME.test(url.hostname)
  ) {
    return null;
  }
  return url.origin;
}

export function generateUseInUseAgentBadge(
  skillInput: string,
  originInput: string,
): BadgeResult {
  const skillUrl = canonicalSkillUrl(skillInput);
  if (!skillUrl) return { ok: false, field: "skill", message: SKILL_MESSAGE };

  const origin = normalizedOrigin(originInput);
  if (!origin) return { ok: false, field: "origin", message: ORIGIN_MESSAGE };

  const link = `${origin}/use?skill=${encodeMarkdownUrlValue(skillUrl)}`;
  const markdown = `[![Use in UseAgent](${USE_BADGE_IMAGE_URL})](${link})`;
  const htmlLink = escapeHtmlAttribute(link);
  const html = `<a href="${htmlLink}"><img src="${USE_BADGE_IMAGE_URL}" alt="Use in UseAgent"></a>`;
  return { ok: true, skillUrl, link, markdown, html };
}
