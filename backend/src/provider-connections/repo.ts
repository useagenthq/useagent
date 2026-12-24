import { and, asc, eq, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { db, type Executor } from "../db/client";
import { withOrgLock } from "../org-lock";
import {
  member,
  providerConnections,
  providerConnectionThreads,
  type ProviderConnectionAuthMethod,
  type ProviderConnectionMetadata,
  type ProviderConnectionProvider,
  type ProviderConnectionStatus,
} from "../db/schema";

export type ProviderConnectionRecord = typeof providerConnections.$inferSelect;

/** What someone who is no longer in a workspace is told, wherever they still ask for something of it. */
export const NOT_A_MEMBER = { error: "not_a_member", message: "You are no longer a member of this workspace." } as const;

/** SQL: the person is in the organization now. Every membership rule outside a web request is this one. */
export const orgMembership = (orgId: SQLWrapper, userId: SQLWrapper): SQL =>
  sql`exists (select 1 from ${member} where ${member.organizationId} = ${orgId} and ${member.userId} = ${userId})`;

/** SQL: there is a person, and they are not in the organization. Never true of work without a person,
 *  which has no membership to lose. */
export const notInOrg = (orgId: SQLWrapper, userId: SQLWrapper): SQL =>
  sql`(${userId} is not null and not ${orgMembership(orgId, userId)})`;

/** Whether the person is in the organization now. */
export async function isOrgMember(orgId: string, userId: string, exec: Executor = db): Promise<boolean> {
  const [row] = await exec
    .select({ userId: member.userId })
    .from(member)
    .where(and(eq(member.organizationId, orgId), eq(member.userId, userId)))
    .limit(1);
  return row !== undefined;
}

/** New work refused: the person it would run for is not in the workspace. */
export class NotAMemberError extends Error {
  readonly code = NOT_A_MEMBER.error;
  /** The refusal every ingress answers with. */
  readonly body = NOT_A_MEMBER;

  constructor() {
    super(NOT_A_MEMBER.message);
    this.name = "NotAMemberError";
  }
}

/** Refuse new work for someone who is not in the organization. Work without a person has no membership to lose. */
export async function assertOrgMember(orgId: string, userId: string | null, exec: Executor = db): Promise<void> {
  if (userId !== null && !(await isOrgMember(orgId, userId, exec))) throw new NotAMemberError();
}

/** Whether the person is an owner or admin of the organization (exact roles). */
export async function isOrgAdmin(orgId: string, userId: string, exec: Executor = db): Promise<boolean> {
  const [row] = await exec
    .select({ role: member.role })
    .from(member)
    .where(and(eq(member.organizationId, orgId), eq(member.userId, userId)))
    .limit(1);
  return row?.role === "owner" || row?.role === "admin";
}

/** `act` for an org owner or admin, authorized in the organisation's turn
 *  (org-lock.ts) as role changes are, so one demoted meanwhile gets nothing
 *  done; null for anyone else. */
export function asOrgAdmin<T>(orgId: string, userId: string, act: () => Promise<T>): Promise<{ readonly value: T } | null> {
  return withOrgLock(orgId, async () => ((await isOrgAdmin(orgId, userId)) ? { value: await act() } : null));
}

export interface ProviderConnectionScope {
  orgId: string;
  userId: string;
}

export interface ProviderThreadBindingScope extends ProviderConnectionScope {
  productThreadId: string;
  connectionId: string;
  authEpoch: string;
}

export interface UpsertProviderConnectionInput extends ProviderConnectionScope {
  provider: ProviderConnectionProvider;
  authMethod: ProviderConnectionAuthMethod;
  status: ProviderConnectionStatus;
  metadata: ProviderConnectionMetadata;
  credentialCiphertext: string;
  iv: string;
  tag: string;
}

async function writeProviderConnection(
  input: UpsertProviderConnectionInput,
  preserveRevoked: boolean,
): Promise<ProviderConnectionRecord | null> {
  const now = new Date();
  const [row] = await db
    .insert(providerConnections)
    .values({
      orgId: input.orgId,
      userId: input.userId,
      provider: input.provider,
      authMethod: input.authMethod,
      status: input.status,
      metadata: input.metadata,
      credentialCiphertext: input.credentialCiphertext,
      iv: input.iv,
      tag: input.tag,
      statusReason: null,
      revokedAt: input.status === "revoked" ? now : null,
    })
    .onConflictDoUpdate({
      target: [
        providerConnections.orgId,
        providerConnections.userId,
        providerConnections.provider,
        providerConnections.authMethod,
      ],
      set: {
        status: input.status,
        metadata: input.metadata,
        credentialCiphertext: input.credentialCiphertext,
        iv: input.iv,
        tag: input.tag,
        statusReason: null,
        revokedAt: input.status === "revoked" ? now : null,
        updatedAt: now,
      },
      ...(preserveRevoked ? { setWhere: eq(providerConnections.status, "connected") } : {}),
    })
    .returning();
  return row ?? null;
}

export async function listProviderConnections(
  scope: ProviderConnectionScope,
): Promise<ProviderConnectionRecord[]> {
  return db
    .select()
    .from(providerConnections)
    .where(
      and(
        eq(providerConnections.orgId, scope.orgId),
        eq(providerConnections.userId, scope.userId),
      ),
    )
    .orderBy(asc(providerConnections.provider), asc(providerConnections.authMethod));
}

export async function findProviderConnection(
  scope: ProviderConnectionScope & {
    provider: ProviderConnectionProvider;
    authMethod?: ProviderConnectionAuthMethod;
  },
): Promise<ProviderConnectionRecord | null> {
  const filters = [
    eq(providerConnections.orgId, scope.orgId),
    eq(providerConnections.userId, scope.userId),
    eq(providerConnections.provider, scope.provider),
  ];
  if (scope.authMethod) filters.push(eq(providerConnections.authMethod, scope.authMethod));
  const [row] = await db
    .select()
    .from(providerConnections)
    .where(and(...filters))
    .orderBy(asc(providerConnections.authMethod))
    .limit(1);
  return row ?? null;
}

export async function upsertProviderConnection(
  input: UpsertProviderConnectionInput,
): Promise<ProviderConnectionRecord> {
  const row = await writeProviderConnection(input, false);
  if (!row) throw new Error("provider connection upsert returned no row");
  return row;
}

export async function upsertProviderConnectionUnlessRevoked(
  input: UpsertProviderConnectionInput,
): Promise<ProviderConnectionRecord | null> {
  return writeProviderConnection(input, true);
}

/** Stamp a platform-baked snapshot on a connection that has none or carries an earlier platform name
 *  (the exact native-image naming contract); custom names are not replaced. */
export async function setProviderSnapshotIfManaged(
  scope: ProviderConnectionScope & {
    provider: ProviderConnectionProvider;
    snapshotName: string;
    expectedUpdatedAt: string;
  },
): Promise<ProviderConnectionRecord | null> {
  const [row] = await db
    .update(providerConnections)
    .set({
      metadata: sql`${providerConnections.metadata} || jsonb_build_object('snapshotName', ${scope.snapshotName}::text)`,
      updatedAt: new Date(),
    })
    .where(and(
      eq(providerConnections.orgId, scope.orgId),
      eq(providerConnections.userId, scope.userId),
      eq(providerConnections.provider, scope.provider),
      eq(providerConnections.authMethod, "api_key"),
      eq(providerConnections.status, "connected"),
      sql`date_trunc('milliseconds', ${providerConnections.updatedAt}) = ${scope.expectedUpdatedAt}::timestamptz`,
      sql`(coalesce(${providerConnections.metadata}->>'snapshotName', '') = '' or ${providerConnections.metadata}->>'snapshotName' ~ '^useagent-native-[0-9a-f]{7}-[0-9a-f]{10}$' or (${providerConnections.provider} = 'box' and ${providerConnections.metadata}->>'snapshotName' ~ '^useagent-opencode-[0-9]+-[0-9]+-[0-9]+$'))`,
    ))
    .returning();
  return row ?? null;
}

export async function revokeProviderConnection(
  scope: ProviderConnectionScope & {
    provider: ProviderConnectionProvider;
    authMethod?: ProviderConnectionAuthMethod;
  },
): Promise<ProviderConnectionRecord | null> {
  const filters = [
    eq(providerConnections.orgId, scope.orgId),
    eq(providerConnections.userId, scope.userId),
    eq(providerConnections.provider, scope.provider),
  ];
  if (scope.authMethod) filters.push(eq(providerConnections.authMethod, scope.authMethod));
  const [row] = await db
    .update(providerConnections)
    .set({ status: "revoked", revokedAt: new Date(), updatedAt: new Date() })
    .where(and(...filters))
    .returning();
  return row ?? null;
}

export async function findProviderThreadBinding(
  scope: ProviderThreadBindingScope,
): Promise<string | null> {
  const [row] = await db
    .select({ providerThreadId: providerConnectionThreads.providerThreadId })
    .from(providerConnectionThreads)
    .where(
      and(
        eq(providerConnectionThreads.orgId, scope.orgId),
        eq(providerConnectionThreads.userId, scope.userId),
        eq(providerConnectionThreads.productThreadId, scope.productThreadId),
        eq(providerConnectionThreads.connectionId, scope.connectionId),
        eq(providerConnectionThreads.authEpoch, scope.authEpoch),
      ),
    )
    .limit(1);
  return row?.providerThreadId ?? null;
}

export async function bindProviderThread(
  scope: ProviderThreadBindingScope & { providerThreadId: string },
): Promise<void> {
  await db
    .insert(providerConnectionThreads)
    .values({
      orgId: scope.orgId,
      userId: scope.userId,
      productThreadId: scope.productThreadId,
      connectionId: scope.connectionId,
      authEpoch: scope.authEpoch,
      providerThreadId: scope.providerThreadId,
    })
    .onConflictDoNothing();

  const established = await findProviderThreadBinding(scope);
  if (established !== scope.providerThreadId) {
    throw new Error("Codex provider thread binding already exists");
  }
}
