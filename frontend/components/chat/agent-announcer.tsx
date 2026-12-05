"use client";

// #350: the one polite live region for the thread. Feeds each render's activity
// through agentAnnouncement and runStartAnnouncement and speaks whatever's new.
// Only ever holds a short sentence, never streamed text.

import { useEffect, useRef, useState } from "react";
import {
  type AgentActivity,
  agentAnnouncement,
  runStartAnnouncement,
  type TurnOutcome,
} from "./agent-announcement";

export function AgentAnnouncer({
  runningRunId,
  outcome,
  turnId,
  approvalId,
  questionId,
  pendingApprovalIds,
}: {
  readonly runningRunId: string | null;
  readonly outcome: TurnOutcome | null;
  readonly turnId: string | null;
  readonly approvalId: string | null;
  readonly questionId: string | null;
  readonly pendingApprovalIds: readonly string[] | null;
}) {
  // Join the ids so the effect dep is a string, not a new array every render.
  const pendingKey = pendingApprovalIds?.join("\u0000") ?? null;
  const prevActivityRef = useRef<AgentActivity | null>(null);
  // Every run this thread has seen running, kept through snapshots that show none.
  const saidRunIdsRef = useRef(new Set<string>());
  const seqRef = useRef(0);
  const [announcement, setAnnouncement] = useState<{ text: string; seq: number } | null>(null);

  useEffect(() => {
    const activity: AgentActivity = {
      runningRunId,
      outcome,
      turnId,
      approvalId,
      questionId,
      pendingApprovalIds: pendingKey === null ? null : pendingKey ? pendingKey.split("\u0000") : [],
    };
    // Something to act on, or a settled turn, wins over a start.
    const message =
      agentAnnouncement(prevActivityRef.current, activity) ??
      runStartAnnouncement(runningRunId, saidRunIdsRef.current);
    prevActivityRef.current = activity;
    // Said now or passed over for a more urgent message: never said later.
    if (runningRunId !== null) saidRunIdsRef.current.add(runningRunId);
    if (message) {
      seqRef.current += 1;
      setAnnouncement({ text: message, seq: seqRef.current });
    }
  }, [runningRunId, outcome, turnId, approvalId, questionId, pendingKey]);

  return (
    <div role="status" aria-live="polite" aria-atomic="true" className="sr-only">
      {/* key changes per event, so two identical sentences in a row still get
          read out instead of being seen as "no change". */}
      {announcement && <span key={announcement.seq}>{announcement.text}</span>}
    </div>
  );
}
