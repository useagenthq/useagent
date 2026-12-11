import type { NativeFrame } from "./native-events";
import { asRecord, isLiveStatus, type PermissionMode, type RunStatus } from "./types";

export type ApprovalDecision = "accept" | "acceptForSession" | "decline" | "cancel";

export interface PendingApproval {
  readonly id: string;
  readonly sessionId: string;
  readonly requestKind: "command" | "file-read" | "file-change" | "other";
  readonly detail?: string;
}

function parseApproval(frame: NativeFrame): PendingApproval | null {
  const payload = asRecord(frame.payload);
  if (typeof payload?.id !== "string" || typeof payload.sessionID !== "string") return null;
  const rawKind = payload.requestKind;
  const requestKind =
    rawKind === "command" || rawKind === "file-read" || rawKind === "file-change"
      ? rawKind
      : "other";
  return {
    id: payload.id,
    sessionId: payload.sessionID,
    requestKind,
    ...(typeof payload.detail === "string" ? { detail: payload.detail } : {}),
  };
}

export function selectPendingApproval(frames: readonly NativeFrame[]): PendingApproval | null {
  const pending = new Map<string, PendingApproval>();
  for (const frame of [...frames].sort((a, b) => a.seq - b.seq)) {
    if (frame.provider !== "t3") continue;
    if (frame.eventType === "approval.requested") {
      if (asRecord(frame.payload)?.answered_by === "safe-operations") continue;
      const approval = parseApproval(frame);
      if (approval) pending.set(approval.id, approval);
      continue;
    }
    if (frame.eventType === "approval.responded" || frame.eventType === "approval.resolved") {
      const payload = asRecord(frame.payload);
      const requestId = typeof payload?.requestId === "string" ? payload.requestId : null;
      if (requestId) pending.delete(requestId);
    }
  }
  return [...pending.values()].at(-1) ?? null;
}

/** The pending approval and the mode of its owning run, found in the existing active-turn scan. */
export function selectPendingApprovalOwner(turns: readonly {
  readonly status: RunStatus;
  readonly run: { readonly id: string; readonly permission_mode?: PermissionMode };
  readonly native?: { readonly nativeFrames: readonly NativeFrame[] };
}[]): { readonly runId: string; readonly request: PendingApproval; readonly sessionGrantAllowed: boolean } | null {
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index];
    if (!turn) continue;
    if (!isLiveStatus(turn.status)) continue;
    const request = selectPendingApproval(turn.native?.nativeFrames ?? []);
    if (request) {
      return {
        runId: turn.run.id,
        request,
        sessionGrantAllowed: turn.run.permission_mode !== "safe-operations",
      };
    }
  }
  return null;
}
