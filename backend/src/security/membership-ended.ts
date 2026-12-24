import { and, asc, eq, inArray, not } from "drizzle-orm";
import { db } from "../db/client";
import { member, runs } from "../db/schema";
import { notInOrg } from "../provider-connections/repo";
import { runnerRegistry } from "../runners/registry";
import { revokeFormerMembersRunners } from "../runners/store";
import { stopRun } from "../runs/stop";
import { turnEndRecorded } from "../runs/turn-liveness";
import { errorMessage } from "../util/error-message";
import { liveActorRunIds } from "../worker";
import { closeConnections, connectedMemberships, membershipKey, type Membership } from "./live-connections";

// What someone who left a workspace, or was removed from it, still has at work
// there: open connections, their own computers, turns. That they are served
// nothing more is asked where each thing is served (provider-connections/repo.ts)
// and holds whatever becomes of this; here ends what was let in before.

/** Who stopped such a turn, on its record. */
const MEMBERSHIP_ENDED_ACTOR = "system:membership-ended";
/** Turns stopped at the same time. Each may wait for its thread's lock, and half of the database pool stays free. */
const STOPS_AT_ONCE = 5;

/** A turn of someone's who is no longer in its workspace, not stopped yet. */
const formerMembersTurn = and(
  inArray(runs.status, ["queued", "running"]),
  notInOrg(runs.orgId, runs.userId),
  not(turnEndRecorded(runs.id)),
);

/** Who is connected to a workspace they are no longer in. */
async function formerMembersConnected(): Promise<Membership[]> {
  const connected = connectedMemberships();
  if (connected.length === 0) return [];
  const rows = await db
    .select({ orgId: member.organizationId, userId: member.userId })
    .from(member)
    .where(inArray(member.userId, connected.map(({ userId }) => userId)));
  const current = new Set(rows.map(membershipKey));
  return connected.filter((membership) => !current.has(membershipKey(membership)));
}

async function closeFormerMembersConnections(orgId: string): Promise<void> {
  for (const former of await formerMembersConnected()) if (former.orgId === orgId) closeConnections(former);
}

async function revokeFormerMembersComputers(orgId: string): Promise<void> {
  for (const id of await revokeFormerMembersRunners(orgId)) runnerRegistry.forget(id);
}

/** Stops each of their turns by itself, keeping what it has written. What their turns delegated runs as them and is
 *  among these; a teammate's own reply in a delegated thread is not, and goes on. */
async function stopFormerMembersTurns(orgId: string): Promise<void> {
  const turns = await db
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.orgId, orgId), formerMembersTurn))
    // Queued before running: stopping a running turn starts the next one of its thread.
    .orderBy(asc(runs.status), asc(runs.createdAt));
  const waiting = turns.values();
  await Promise.all(Array.from({ length: STOPS_AT_ONCE }, async () => {
    for (const { id } of waiting) {
      await stopRun({ orgId, actorId: MEMBERSHIP_ENDED_ACTOR, runId: id, alone: true }).catch((error: unknown) =>
        console.error(`[membership] run ${id} of a former member was not stopped:`, errorMessage(error)));
    }
  }));
}

/** End everything former members of the workspace still have at work in it. Never rejects, and no part waits for another. */
export async function endFormerMembersWork(orgId: string): Promise<void> {
  const parts = await Promise.allSettled([
    closeFormerMembersConnections(orgId),
    revokeFormerMembersComputers(orgId),
    stopFormerMembersTurns(orgId),
  ]);
  for (const part of parts) {
    if (part.status === "rejected") console.error(`[membership] what former members have at work in ${orgId} was not ended:`, errorMessage(part.reason));
  }
}

let sweeping = false;

/** The same for a membership that ended without it: the process died in between, or the row was deleted by hand.
 *  Called from the fleet's loop, which does not wait for it. It asks the database nothing while nobody is connected
 *  and no turn is at work, except once `atStart`: a turn that was queued when the process died is at work nowhere. */
export async function sweepFormerMembers({ atStart = false } = {}): Promise<void> {
  if (sweeping) return;
  sweeping = true;
  try {
    const orgs = new Set((await formerMembersConnected()).map(({ orgId }) => orgId));
    const live = liveActorRunIds();
    if (atStart || live.length > 0) {
      const rows = await db.selectDistinct({ orgId: runs.orgId }).from(runs).where(and(atStart ? undefined : inArray(runs.id, live), formerMembersTurn));
      for (const { orgId } of rows) if (orgId) orgs.add(orgId);
    }
    // One after the other: each may hold as many database connections as it stops turns at once.
    for (const orgId of orgs) await endFormerMembersWork(orgId);
  } catch (error) {
    console.error("[membership] looking for former members failed:", errorMessage(error));
  } finally {
    sweeping = false;
  }
}
