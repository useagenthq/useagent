import type { SkillImportCandidate } from "./skills-api";

export const ONLY_SKILL_MD_IMPORTED =
  "Only SKILL.md is imported today. Bundled files are not included.";

export function formatSkillFiles(files: string[], truncated?: boolean): string {
  return `${files.join(", ")}${truncated ? " and more" : ""}`;
}

/** `filesTruncated` alone is not enough: a repository too large to list in full sets it on every skill. */
export function hasBundledFiles(
  candidate: Pick<SkillImportCandidate, "path" | "files">,
): boolean {
  const skillFile = candidate.path.slice(candidate.path.lastIndexOf("/") + 1);
  return candidate.files?.some((file) => file !== skillFile) ?? false;
}
