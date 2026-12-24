/**
 * Membership for fixtures that name an organization and a user only by id.
 * A turn, its tools and its model calls are served only to members of the org
 * (src/provider-connections/repo.ts), so such a fixture makes its person one.
 * Imports no app module: suites that must not boot the app use it too.
 */
import { member, organization, user } from "../src/db/auth-schema";
import { db } from "../src/db/client";

/** Make `userId` a member of `orgId`, creating either when it does not exist. */
export async function ensureMember(orgId: string, userId: string): Promise<void> {
  await db.insert(user).values({ id: userId, name: userId, email: `${userId}@members.test`, emailVerified: true }).onConflictDoNothing();
  await db.insert(organization).values({ id: orgId, name: orgId, slug: `members-${orgId}`, createdAt: new Date() }).onConflictDoNothing();
  await db.insert(member).values({ id: `member-${orgId}-${userId}`, organizationId: orgId, userId, role: "member", createdAt: new Date() }).onConflictDoNothing();
}
