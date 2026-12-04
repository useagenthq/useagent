import { afterEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

if (typeof window === "undefined") GlobalRegistrator.register({ url: "http://localhost:3000/" });

const { createSkill, SkillSaveError, updateSkill } = await import("./skills-api");

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("skill save errors", () => {
  test("a JSON conflict keeps the status and server message", async () => {
    globalThis.fetch = (async () =>
      Response.json(
        { error: "a skill with that name already exists" },
        { status: 409 },
      )) as typeof fetch;

    try {
      await createSkill({
        name: "Taken",
        description: "description",
        tags: [],
        sections: { overview: [], procedure: [], verify: [] },
      });
      throw new Error("expected createSkill to reject");
    } catch (error) {
      expect(error).toBeInstanceOf(SkillSaveError);
      expect((error as { status: number }).status).toBe(409);
      expect((error as Error).message).toBe("a skill with that name already exists");
    }
  });

  test("a non-JSON failure keeps the update status and fallback message", async () => {
    globalThis.fetch = (async () => new Response("bad gateway", { status: 500 })) as typeof fetch;

    try {
      await updateSkill("skill-1", { name: "Still here" });
      throw new Error("expected updateSkill to reject");
    } catch (error) {
      expect(error).toBeInstanceOf(SkillSaveError);
      expect((error as { status: number }).status).toBe(500);
      expect((error as Error).message).toBe("update skill 500");
    }
  });
});
