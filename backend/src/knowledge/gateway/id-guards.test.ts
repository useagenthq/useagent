import { describe, expect, test } from "bun:test";
import { executeSkillTool } from "./skill-tools";
import { executeTaskTool } from "./task-tools";
import type { ToolTokenClaims } from "./token";

const claims: ToolTokenClaims = {
  orgId: "org-1",
  userId: "user-1",
  threadId: "thread-1",
  runId: "run-1",
  scope: "run",
  exp: Date.now() + 60_000,
};

describe("gateway id guards", () => {
  test("skill_activate answers a skill name as not found without a database query", async () => {
    const result = await executeSkillTool(claims, "skill_activate", {
      skillId: "release-checklist",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toBe(
      "That skill is not available to this organization. Call skills_list to see the available skills, then activate one of them by its exact id.",
    );
  });

  test("task_update answers a task name as not found without a database query", async () => {
    const result = await executeTaskTool(claims, "task_update", { taskId: "TASK-1" });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toBe("That task is not available to this organization.");
  });

  test("task_update answers a task name patch as not found without a database query", async () => {
    const result = await executeTaskTool(claims, "task_update", {
      taskId: "TASK-1",
      title: "x",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toBe("That task is not available to this organization.");
  });

  test("task_update validates status before looking up a task name", async () => {
    const result = await executeTaskTool(claims, "task_update", {
      taskId: "TASK-1",
      status: "finished",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toBe(
      "task_update: status must be one of: todo, in_progress, done, archived.",
    );
  });
});
