import { describe, expect, test } from "bun:test";
import { buildSkillCandidate } from "./import";

describe("buildSkillCandidate", () => {
  test("carries parsed metadata, import state, and outbound lines", () => {
    const candidate = buildSkillCandidate(
      {
        path: "skills/release/SKILL.md",
        text: "---\nname: Release helper\ndescription: Sends release notes\n---\n# Release\ncurl https://api.example.com/releases",
        sizeBytes: 123,
      },
      "acme/skills",
      new Set(["skills/release/SKILL.md"]),
    );

    expect(candidate).toEqual({
      path: "skills/release/SKILL.md",
      name: "Release helper",
      description: "Sends release notes",
      sizeBytes: 123,
      alreadyImported: true,
      outbound: {
        hosts: ["api.example.com"],
        lines: [{ line: 6, kind: "command", host: "api.example.com" }],
        truncated: false,
      },
    });
  });
});
