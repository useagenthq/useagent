import type { Metadata } from "next";
import { AppShell } from "@/components/shell/app-shell";
import { ThreadSidebar } from "@/components/shell/thread-sidebar";
import { UseSkillShowcase } from "./use-skill-showcase";

export const metadata: Metadata = {
  title: "Use skill sample - UseAgent",
  description: "The GitHub skill preview shown before import.",
};

export default function UseSkillSamplePage() {
  return (
    <AppShell sidebar={<ThreadSidebar />} collapseSidebarAtTablet>
      <div className="mx-auto w-full max-w-2xl p-6 lg:p-8">
        <UseSkillShowcase />
      </div>
    </AppShell>
  );
}
