// Mounts the running footer beside the thread's announcer, the way SessionView
// renders them, and watches every live region (#338): the start of a run is
// said once, and the footer's ticking clock never changes a live region.
import { expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

if (typeof window === "undefined") GlobalRegistrator.register({ url: "http://localhost:3000/" });

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { AgentAnnouncer } = await import("@/components/chat/agent-announcer");
const { RunningFooter } = await import("./running-footer");

import type { RunningStatus } from "./running-phase";

const status: RunningStatus = {
  phase: "working",
  label: "Working",
  sentence: "bun run typecheck",
  toolCalls: 3,
  agentsRunning: 1,
  agentsDone: 2,
};

function Thread({ running, startedAt }: { running: boolean; startedAt: string }) {
  return (
    <>
      <AgentAnnouncer
        runningRunId={running ? "r1" : null}
        outcome={null}
        turnId="r1"
        approvalId={null}
        questionId={null}
        pendingApprovalIds={[]}
      />
      {running && <RunningFooter status={status} model="m" startedAt={startedAt} onStop={() => {}} />}
    </>
  );
}

test("a run start is said once and the ticking clock changes no live region", async () => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const startedAt = new Date(Date.now() - 65_000).toISOString();
  try {
    act(() => root.render(<Thread running={false} startedAt={startedAt} />));
    const announcer = container.querySelector('[aria-live="polite"]');
    expect(announcer?.textContent).toBe("");

    act(() => root.render(<Thread running startedAt={startedAt} />));
    expect(announcer?.textContent).toBe("The agent is working.");

    const regions = [...container.querySelectorAll('[role="status"], [aria-live]')];
    let regionChanges = 0;
    const count = (records: MutationRecord[]) => {
      for (const record of records) {
        if (regions.some((region) => region.contains(record.target))) regionChanges += 1;
      }
    };
    const observer = new MutationObserver(count);
    observer.observe(container, { childList: true, characterData: true, subtree: true });
    const clock = container.querySelector('[data-session-ui="running-footer"] .font-mono');
    const before = clock?.textContent;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_100));
    });
    count(observer.takeRecords());
    observer.disconnect();

    // The clock ticked, and no live region heard it or repeated the start.
    expect(clock?.textContent).not.toBe(before);
    expect(regionChanges).toBe(0);
    expect(announcer?.textContent).toBe("The agent is working.");
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});
