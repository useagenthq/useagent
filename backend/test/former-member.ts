/**
 * What the former-member suites share: a workspace, a person in it who also has
 * a workspace of their own, and the two ways their membership ends.
 */
import { and, eq } from "drizzle-orm";
import { member } from "../src/db/auth-schema";
import { db } from "../src/db/client";
import { runs } from "../src/db/schema";
import { createOrgSession, joinOrg, json, uid, userIdOf, type OrgSession } from "./helpers";

export interface Turn { readonly id: string; readonly orgId: string; readonly userId: string }

/** A turn at work on its own thread, on a model of the member's own key. */
export async function runningTurn(orgId: string, userId: string | null, more: Partial<typeof runs.$inferInsert> = {}): Promise<string> {
  const id = uid("run-former");
  await db.insert(runs).values({
    id, orgId, userId, threadId: id, prompt: "x", model: "anthropic/claude-sonnet-4", engine: "opencode", status: "running", ...more,
  });
  return id;
}

const statusOf = async (id: string) => (await db.select({ status: runs.status }).from(runs).where(eq(runs.id, id)))[0]?.status;

export async function statusesOf<Name extends string>(ids: Record<Name, string>) {
  const statuses = await Promise.all(Object.values<string>(ids).map(statusOf));
  return Object.fromEntries(Object.keys(ids).map((name, index) => [name, statuses[index]])) as Record<Name, Awaited<ReturnType<typeof statusOf>>>;
}

/** What became of these turns once they had time to stop. */
export async function afterStop<Name extends string>(ids: Record<Name, string>) {
  const until = Date.now() + 8_000;
  while (Date.now() < until && Object.values(await statusesOf(ids)).some((status) => status !== "failed")) await Bun.sleep(25);
  return statusesOf(ids);
}

export interface People {
  readonly owner: OrgSession;
  readonly person: OrgSession;
  readonly userId: string;
  readonly here: Turn;
  readonly elsewhere: Turn;
}

/** A person at work in `owner`'s workspace and, at the same time, in their own. */
export async function people(label: string): Promise<People> {
  const owner = await createOrgSession(`${label}-owner`);
  const person = await joinOrg(owner, label);
  const userId = await userIdOf(person);
  return {
    owner, person, userId,
    here: { id: await runningTurn(owner.orgId, userId), orgId: owner.orgId, userId },
    elsewhere: { id: await runningTurn(person.orgId, userId), orgId: person.orgId, userId },
  };
}

export const ENDINGS = {
  removed: ({ owner, person }: People) => json("/api/auth/organization/remove-member", {
    method: "POST", cookies: owner.cookies, body: { memberIdOrEmail: person.email, organizationId: owner.orgId },
  }),
  left: ({ owner, person }: People) => json("/api/auth/organization/leave", {
    method: "POST", cookies: person.cookies, body: { organizationId: owner.orgId },
  }),
};

/** The membership row goes with nothing else: the process died before its clean-up, or it was deleted by hand. */
export async function membershipGone({ here, userId }: People): Promise<void> {
  await db.delete(member).where(and(eq(member.organizationId, here.orgId), eq(member.userId, userId)));
}
