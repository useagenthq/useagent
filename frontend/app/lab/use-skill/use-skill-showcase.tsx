"use client";

import { SkillPreviewCard } from "@/app/(workspace)/use/use-skill-client";

export function UseSkillShowcase() {
  return (
    <SkillPreviewCard
      candidate={{
        path: "skills/review/SKILL.md",
        name: "Review changes",
        description: "Review a change carefully and report actionable findings.",
        sizeBytes: 2460,
        alreadyImported: false,
      }}
      importing={false}
      error={null}
      onUse={() => {}}
    />
  );
}
