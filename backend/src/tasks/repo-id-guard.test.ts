import { describe, expect, test } from "bun:test";
import { getSkillForOrg } from "../skills/repo";
import { deleteTask, getTaskForOrg, updateTask } from "./repo";

describe("repository id guards", () => {
  test("malformed ids resolve to null without a database query", async () => {
    expect(await getTaskForOrg("org-1", "TASK-1")).toBeNull();
    expect(await updateTask("org-1", "TASK-1", { title: "x" })).toBeNull();
    expect(await deleteTask("org-1", "TASK-1")).toBeNull();
    expect(await getSkillForOrg("org-1", "release-checklist")).toBeNull();
  });
});
