"use client";

import { SkillPreviewCard } from "@/app/(workspace)/use/use-skill-client";

export function UseSkillShowcase() {
  return (
    <div className="flex flex-col gap-8">
      <div className="flex flex-col gap-3">
        <p className="text-mono-label text-text-tertiary">Complete scan</p>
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
      </div>
      <div className="flex flex-col gap-3">
        <p className="text-mono-label text-text-tertiary">Incomplete scan</p>
        <SkillPreviewCard
          candidate={{
            path: "skills/accessibility/SKILL.md",
            name: "Check accessibility",
            description: "Review an interface for keyboard, focus, and screen reader issues.",
            sizeBytes: 3184,
            alreadyImported: false,
          }}
          importing={false}
          error={null}
          onUse={() => {}}
          scanTruncated
          scanHasSkipped
        />
      </div>
    </div>
  );
}
