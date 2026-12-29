import {
  parseProviderSessionBinding,
  type ProviderSessionBinding,
} from "@useagent/agent-harness/canonical";
import { and, desc, eq, isNotNull, isNull, ne } from "drizzle-orm";
import { db, type Executor } from "../db/client";
import { runs } from "../db/schema";
import { MAX_PREAMBLE_MEMORY_KEYS, type PreambleHashes } from "../engines/turn-prompt";

type RunRecord = typeof runs.$inferSelect;

/** Durable provider-session authority for a run. The legacy native id remains
 * mirrored for old readers, while the typed binding is the resumable truth. */
export async function setRunProviderSession(
  id: string,
  binding: ProviderSessionBinding,
  exec: Executor = db,
): Promise<void> {
  const parsed = parseProviderSessionBinding(binding);
  if (!parsed) throw new Error("setRunProviderSession: invalid provider session binding");
  const updated = await exec
    .update(runs)
    .set({
      engineSessionId: parsed.nativeSessionId,
      providerSession: parsed,
    })
    .where(eq(runs.id, id))
    .returning({ id: runs.id });
  if (updated.length === 0) {
    throw new Error(`setRunProviderSession: run ${id} not found (no row updated)`);
  }
}

/** Legacy native-session persistence. Writing through this compatibility path
 * deliberately clears typed authority so a partial binding cannot be resumed. */
export async function setRunEngineSession(
  id: string,
  sessionId: string,
  exec: Executor = db,
): Promise<void> {
  const updated = await exec
    .update(runs)
    .set({ engineSessionId: sessionId, providerSession: null })
    .where(eq(runs.id, id))
    .returning({ id: runs.id });
  if (updated.length === 0) {
    throw new Error(`setRunEngineSession: run ${id} not found (no row updated)`);
  }
}

export interface ThreadProviderSessionState {
  readonly binding: ProviderSessionBinding | null;
  readonly legacySessionId: string | null;
  /** The preamble that session held after its last delivered prompt. */
  readonly preambleHashes: PreambleHashes | null;
}

const memoryKeysOf = (value: unknown): readonly string[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const keys = value
    .filter((item): item is string => typeof item === "string" && item.length > 0)
    .slice(-MAX_PREAMBLE_MEMORY_KEYS);
  return keys.length > 0 ? keys : undefined;
};

const preambleHashesOf = (value: unknown): PreambleHashes | null => {
  const hashes = value as Partial<PreambleHashes> | null;
  if (typeof hashes?.rules !== "string" || typeof hashes.catalog !== "string") return null;
  const memoryKeys = memoryKeysOf(hashes.memoryKeys);
  return {
    rules: hashes.rules,
    catalog: hashes.catalog,
    ...(typeof hashes.bots === "string" ? { bots: hashes.bots } : {}),
    ...(typeof hashes.resources === "string" ? { resources: hashes.resources } : {}),
    ...(typeof hashes.botIdentity === "string" ? { botIdentity: hashes.botIdentity } : {}),
    ...(memoryKeys ? { memoryKeys } : {}),
  };
};

/** Most recent same-engine provider session in a thread, excluding the turn
 * being admitted. A thread may mix engines; native sessions never transfer. */
export async function getThreadProviderSessionState(
  orgId: string | null,
  threadId: string,
  engine: string,
  excludeRunId: string,
): Promise<ThreadProviderSessionState> {
  const [row] = await db
    .select({
      binding: runs.providerSession,
      legacySessionId: runs.engineSessionId,
      preambleHashes: runs.preambleHashes,
    })
    .from(runs)
    .where(
      and(
        eq(runs.threadId, threadId),
        orgId === null ? isNull(runs.orgId) : eq(runs.orgId, orgId),
        eq(runs.engine, engine as RunRecord["engine"]),
        ne(runs.id, excludeRunId),
        isNotNull(runs.engineSessionId),
      ),
    )
    .orderBy(desc(runs.createdAt), desc(runs.id))
    .limit(1);
  return {
    binding: parseProviderSessionBinding(row?.binding),
    legacySessionId: row?.legacySessionId ?? null,
    preambleHashes: preambleHashesOf(row?.preambleHashes),
  };
}

/** Compatibility helper for callers not yet migrated to typed authority. */
export async function getThreadEngineSession(
  orgId: string | null,
  threadId: string,
  engine: string,
  excludeRunId: string,
): Promise<string | null> {
  const state = await getThreadProviderSessionState(orgId, threadId, engine, excludeRunId);
  return state.binding?.nativeSessionId ?? state.legacySessionId;
}
