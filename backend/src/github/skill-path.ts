/** Is this tree path a SKILL.md filename, case-insensitive, in any directory? */
export function isSkillPath(path: string): boolean {
  return (path.split("/").pop() ?? "").toLowerCase() === "skill.md";
}
