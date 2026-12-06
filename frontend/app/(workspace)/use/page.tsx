import type { Metadata } from "next";
import { parsePublicSkillRef } from "@/app/(library)/skills/public-repo-ref";
import { UseSkillClient } from "./use-skill-client";

export const metadata: Metadata = {
  title: "Use a skill - UseAgent",
  description: "Review and use a skill from GitHub.",
};

export default async function UseSkillPage({
  searchParams,
}: {
  searchParams: Promise<{ skill?: string | string[] }>;
}) {
  const value = (await searchParams).skill;
  const skillRef = typeof value === "string" ? parsePublicSkillRef(value) : null;

  return (
    <div className="mx-auto w-full max-w-2xl p-6 lg:p-8">
      <UseSkillClient skillRef={skillRef} />
    </div>
  );
}
