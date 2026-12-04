import { and, eq, inArray, like, sql } from "drizzle-orm";
import { db, type DbTx, type Executor } from "../db/client";
import { providerEvents, runs } from "../db/schema";
import { makeNativeFrame, publishNativeFrame } from "./native-events";
import { errorMessage } from "../util/error-message";
import { noteCaptureLoss } from "./capture-loss";
import { executionGraphEnabled } from "./execution-graph-switch";
import { writeExecutionGraph } from "./execution-graph-writer";
import { awaitWithSignal } from "../util/abortable-operation";

export const PROVIDER_PAYLOAD_CAP_BYTES = 32 * 1_024;
export const CHILD_TRANSCRIPT_PAYLOAD_CAP_BYTES = 512 * 1_024;
const textEncoder = new TextEncoder();

export function serializeProviderPayload(
  value: unknown,
  capBytes = PROVIDER_PAYLOAD_CAP_BYTES,
): string | null {
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) return null;
    const bytes = textEncoder.encode(serialized).byteLength;
    if (bytes <= capBytes) return serialized;
    return JSON.stringify({
      _truncated: true,
      _original_bytes: bytes,
      _reason: "provider payload exceeded durable byte limit",
    });
  } catch {
    return null;
  }
}

export type ProviderEventInput = {
  /** Stable id — one row per native part (revisions upsert) or lifecycle key. */
  id: string;
  runId: string;
  threadId: string;
  provider: string;
  eventType: string;
  nativeSessionId?: string | null;
  nativeParentSessionId?: string | null;
  nativeMessageId?: string | null;
  nativePartId?: string | null;
  nativeCallId?: string | null;
  payload?: unknown;
};

export function providerPayloadCapBytes(
  input: Pick<ProviderEventInput,
    | "eventType"
    | "nativeSessionId"
    | "nativeParentSessionId"
    | "nativeMessageId"
  >,
): number {
  return input.eventType.startsWith("t3.activity.child.message.") &&
      !!input.nativeSessionId &&
      !!input.nativeParentSessionId &&
      !!input.nativeMessageId
    ? CHILD_TRANSCRIPT_PAYLOAD_CAP_BYTES
    : PROVIDER_PAYLOAD_CAP_BYTES;
}

/** Namespace provider-native event ids by run before using the global row key. */
export function scopedProviderEventId(runId: string, eventId: string): string {
  const prefix = `${runId}:`;
  return eventId.startsWith(prefix) ? eventId : `${prefix}${eventId}`;
}

// ---------------------------------------------------------------------------
// Per-run native-frame SEQUENCER — the invariant the reconnect cursor depends on.
//
// The client's SSE reconnect sends `?cursor=<highest seq seen>` and the server
// replays `seq > cursor` (native-events.getNativeFramesSince). That is lossless
// ONLY if, for every run, the live lane assigns a UNIQUE, MONOTONIC seq and
// PUBLISHES frames in ascending seq order — otherwise "highest seq seen" is not a
// safe low-water mark and a lower seq is skipped forever on reconnect.
//
// Two ways that invariant used to break (the GAP-1 loss window):
//   1. NON-UNIQUE seq — two independent emitters minted seq 0 for the same run
//      (opencode capture started its counter at 0; the retrieval ledger hard-coded
//      seq 0). A cursor of 0 then skipped the OTHER row that shared it.
//   2. OUT-OF-ORDER publish — captures were fire-and-forget (`void
//      recordProviderEvent`), so their durable insert+publish resolved in DB-
//      latency order, not call order. A client that advanced its cursor to a
//      higher seq lost a lower seq delivered late when the socket dropped between.
//
// Fix: a single per-run counter mints the seq (unique + monotonic across ALL
// emitters), and a per-run serial chain runs persist→publish in call order so the
// lane is strictly ascending. The counter is seeded lazily from the DB max (so a
// re-created entry after idle eviction never resets), and the entry is evicted
// once its chain goes idle so the map stays bounded.
// ---------------------------------------------------------------------------

interface RunSequencer {
  /** Serial chain: each capture runs after the previous, so publishes are ordered. */
  chain: Promise<void>;
  /** Next seq to mint; null until seeded from the DB max on the first capture. */
  nextSeq: number | null;
}

const runSequencers = new Map<string, RunSequencer>();

/** Delays before the second and third attempt of a failed capture write. A write that
 *  still fails and was not `required` is a lost frame: see capture-loss.ts for the
 *  ledger and the seal it degrades. */
const CAPTURE_RETRY_DELAYS_MS = [100, 400] as const;

async function persistWithRetry(inputs: readonly ProviderEventInput[], seq: RunSequencer, fence?: WriteFence): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await persistBatchAndPublish(inputs, seq, fence);
      return;
    } catch (err) {
      if (err instanceof CaptureFenceError) throw err;
      const delay = CAPTURE_RETRY_DELAYS_MS[attempt];
      if (delay === undefined) throw err;
      console.warn(
        `[provider-events] capture attempt ${attempt + 1} failed (${inputs[0]?.eventType}); retrying in ${delay}ms:`,
        errorMessage(err),
        `run=${inputs[0]?.runId} event=${inputs[0]?.id}`,
      );
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}

/**
 * Drain/seal barrier: await every provider-event write CURRENTLY in flight for a run.
 * Captures are fire-and-forget (`void recordProviderEvent`), so at the moment the
 * canonicalization outbox reads the source watermark a queued write may not have
 * committed yet - it would then commit AFTER both watermark reads and be silently
 * missed. Awaiting the run's serial chain here forces those in-flight writes to commit
 * before the `before` watermark is taken; the `after` re-read still catches anything that
 * arrives during the translate. For a SETTLED run no new captures start, so one drain
 * seals the source. Process-local (single-replica scope, documented); resolves
 * immediately when the run has no in-flight chain.
 */
export async function drainProviderEvents(runId: string): Promise<void> {
  const entry = runSequencers.get(runId);
  if (!entry) return;
  try {
    await entry.chain;
  } catch {
    /* chain failures are already swallowed+logged by recordProviderEvent */
  }
}

/** Whether a provider event with this stable id is durably persisted. Used by strict/critical
 *  callers (command catalogs) to verify a capture landed and retry the idempotent upsert if the
 *  serial chain swallowed a failure. */
export async function providerEventExists(id: string): Promise<boolean> {
  const [row] = await db
    .select({ id: providerEvents.id })
    .from(providerEvents)
    .where(eq(providerEvents.id, id))
    .limit(1);
  return !!row;
}

export interface StableProviderEvent {
  readonly id: string;
  readonly runId: string;
  readonly threadId: string;
  readonly provider: string;
  readonly eventType: string;
  readonly payload: string | null;
}

/** Read one stable lifecycle event only inside its exact run/thread scope. */
export async function readStableProviderEvent(input: {
  readonly id: string;
  readonly runId: string;
  readonly threadId: string;
}, exec: Executor = db): Promise<StableProviderEvent | null> {
  const [row] = await exec
    .select({
      id: providerEvents.id,
      runId: providerEvents.runId,
      threadId: providerEvents.threadId,
      provider: providerEvents.provider,
      eventType: providerEvents.eventType,
      payload: providerEvents.payload,
    })
    .from(providerEvents)
    .where(and(
      eq(providerEvents.id, input.id),
      eq(providerEvents.runId, input.runId),
      eq(providerEvents.threadId, input.threadId),
    ))
    .limit(1);
  return row ?? null;
}

/** Highest seq already persisted for a run (−1 when none) — seeds the counter so
 *  a re-created sequencer continues the sequence instead of colliding. */
async function highestSeq(runId: string, exec: Executor = db): Promise<number> {
  const [row] = await exec
    .select({ max: sql<number | null>`max(${providerEvents.seq})` })
    .from(providerEvents)
    .where(eq(providerEvents.runId, runId));
  return row?.max ?? -1;
}

/**
 * Lossless-at-latest-revision capture: idempotent upsert by native identity, then
 * a live native frame published to SSE subscribers. Serialized per run and stamped
 * with a unique, monotonic seq (see the sequencer note above) so the reconnect
 * cursor never skips a frame. MUST never fail a run — the serial chain always stays
 * resolvable (a rejected link would stall every later capture for the run), so a
 * failure is caught + logged rather than propagated. Callers that AWAIT the returned
 * promise get persist-before-continue; pass `{ critical: true }` for an authoritative
 * frame (e.g. a command catalog) so a failure logs at ERROR level (visible), not just
 * a warning. The returned promise normally resolves once THIS event (and every
 * earlier one in the run's chain) has persisted or been logged-and-swallowed.
 * `{ required: true }` returns the unswallowed attempt to its authoritative
 * caller while the stored sequencer chain still catches the failure and remains
 * usable for later events. `fence` makes the write conditional on an ownership check
 * run inside the write's own transaction (see WriteFence); a fenced write is always
 * `required`, since the caller must learn that its claim is gone. Persistence failures
 * get the bounded retry, but a lost fence rejects immediately. A write that still
 * fails and was neither required nor fenced is counted as a lost frame.
 */
/**
 * Whether any turn of this thread answered a native approval with "always allow
 * this session", or set out to: the runtime keeps such a grant on the provider
 * session, so a later turn in a narrower mode could write without a new
 * request. Read from our own durable records only: the intent written before
 * the grant is dispatched (approval.responding) and the receipt written after
 * (approval.responded). An intent without a receipt is a grant whose outcome is
 * uncertain, and counts.
 */
export async function threadHasSessionGrant(threadId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: providerEvents.id })
    .from(providerEvents)
    .where(and(
      eq(providerEvents.threadId, threadId),
      inArray(providerEvents.eventType, ["approval.responding", "approval.responded"]),
      like(providerEvents.payload, '%"decision":"acceptForSession"%'),
    ))
    .limit(1);
  return row !== undefined;
}

export function recordProviderEvent(
  input: ProviderEventInput,
  opts: { critical?: boolean; required?: boolean; fence?: WriteFence } = {},
): Promise<void> {
  return recordProviderEvents([input], opts);
}

/** A message revision's bounded segments commit together. The existing per-run
 * sequencer and fence also cover batches, so sealing cannot capture half a reply. */
export function recordProviderEvents(
  inputs: readonly ProviderEventInput[],
  opts: { critical?: boolean; required?: boolean; fence?: WriteFence } = {},
): Promise<void> {
  const input = inputs[0];
  if (!input) return Promise.resolve();
  if (inputs.some((event) => event.runId !== input.runId || event.threadId !== input.threadId)) {
    return Promise.reject(new Error("Provider capture batch must belong to one run and thread"));
  }
  let seq = runSequencers.get(input.runId);
  if (!seq) {
    seq = { chain: Promise.resolve(), nextSeq: null };
    runSequencers.set(input.runId, seq);
  }
  const entry = seq;
  const fence = opts.fence;
  const attempt = entry.chain.then(() => persistWithRetry(inputs, entry, fence));
  const done = attempt.catch((err) => {
      if (err instanceof CaptureFenceError) return; // the fenced caller sees the rejection; nothing was written
      const msg = errorMessage(err);
      // The chain must stay resolved (a rejected link stalls the run's later captures), so
      // failures are logged, not thrown. `critical` raises the level so an authoritative frame
      // (a command catalog) fails VISIBLY instead of being silently dropped.
      if (opts.critical) console.error(`[provider-events] CRITICAL capture failed (${input.eventType}):`, msg, `run=${input.runId} event=${input.id}`);
      else console.warn("[provider-events] capture failed:", msg, `run=${input.runId} event=${input.id}`);
      // A required capture hands its failure to the caller, who retries or fails the run.
      // Anything else is a LOST frame: record it so the run seals degraded, never complete.
      if (!opts.required && !fence) noteCaptureLoss(input, msg);
  });
  entry.chain = done;
  // Idle-evict when this link is the tail and has settled, so the map only holds
  // runs with in-flight captures. A later event re-creates + re-seeds the entry.
  void done.finally(() => {
    if (runSequencers.get(input.runId) === entry && entry.chain === done) {
      runSequencers.delete(input.runId);
    }
  });
  return opts.required || fence ? attempt : done; // a fenced write is always required
}

/**
 * Immutable lifecycle capture: insert the stable event exactly once and report
 * whether this caller won the insert. Unlike recordProviderEvent, a retry never
 * revises or re-publishes an existing row. Persistence failures propagate to the
 * caller while the shared per-run chain remains usable for a later repair retry.
 */
export function recordProviderEventIfAbsent(
  input: ProviderEventInput,
  opts: {
    readonly signal?: AbortSignal;
    readonly beforeCommit?: (tx: DbTx) => Promise<void>;
  } = {},
): Promise<boolean> {
  let seq = runSequencers.get(input.runId);
  if (!seq) {
    seq = { chain: Promise.resolve(), nextSeq: null };
    runSequencers.set(input.runId, seq);
  }
  const entry = seq;
  const attempt = entry.chain.then(() => {
    opts.signal?.throwIfAborted();
    return persistAndPublishIfAbsent(input, entry, opts);
  });
  const done = attempt.then(() => undefined).catch((err) => {
    console.error(
      `[provider-events] CRITICAL immutable capture failed (${input.eventType}):`,
      errorMessage(err),
      `run=${input.runId} event=${input.id}`,
    );
  });
  entry.chain = done;
  void done.finally(() => {
    if (runSequencers.get(input.runId) === entry && entry.chain === done) {
      runSequencers.delete(input.runId);
    }
  });
  return opts.signal
    ? awaitWithSignal(() => attempt, opts.signal)
    : attempt;
}

async function persistAndPublishIfAbsent(
  input: ProviderEventInput,
  seq: RunSequencer,
  opts: {
    readonly signal?: AbortSignal;
    readonly beforeCommit?: (tx: DbTx) => Promise<void>;
  },
): Promise<boolean> {
  const persist = (exec: Executor) => persistProviderEventIfAbsent(input, seq, exec, opts.signal);
  const persisted = opts.signal || opts.beforeCommit
    ? await db.transaction(async (tx) => {
        opts.signal?.throwIfAborted();
        await opts.beforeCommit?.(tx);
        opts.signal?.throwIfAborted();
        return persist(tx);
      })
    : await persist(db);
  if (!persisted) return false;

  if (executionGraphEnabled()) {
    await writeExecutionGraph(input, persisted.assignedSeq);
  }
  publishNativeFrame(input.runId, persisted.frame);
  return true;
}

async function persistProviderEventIfAbsent(
  input: ProviderEventInput,
  seq: RunSequencer,
  exec: Executor,
  signal?: AbortSignal,
): Promise<{
  readonly assignedSeq: number;
  readonly frame: ReturnType<typeof makeNativeFrame>;
} | null> {
  if (seq.nextSeq === null) seq.nextSeq = (await highestSeq(input.runId, exec)) + 1;
  signal?.throwIfAborted();
  const assignedSeq = seq.nextSeq++;
  const payload = input.payload === undefined
    ? null
    : serializeProviderPayload(input.payload, providerPayloadCapBytes(input));
  const inserted = await exec
    .insert(providerEvents)
    .values({
      id: input.id,
      runId: input.runId,
      threadId: input.threadId,
      seq: assignedSeq,
      provider: input.provider,
      eventType: input.eventType,
      nativeSessionId: input.nativeSessionId ?? null,
      nativeParentSessionId: input.nativeParentSessionId ?? null,
      nativeMessageId: input.nativeMessageId ?? null,
      nativePartId: input.nativePartId ?? null,
      nativeCallId: input.nativeCallId ?? null,
      payload,
    })
    .onConflictDoNothing({ target: providerEvents.id })
    .returning({ id: providerEvents.id });
  signal?.throwIfAborted();
  if (inserted.length === 0) return null;
  return {
    assignedSeq,
    frame: makeNativeFrame({
      eventId: input.id,
      seq: assignedSeq,
      provider: input.provider,
      eventType: input.eventType,
      sessionId: input.nativeSessionId ?? null,
      parentSessionId: input.nativeParentSessionId ?? null,
      messageId: input.nativeMessageId ?? null,
      partId: input.nativePartId ?? null,
      callId: input.nativeCallId ?? null,
      payloadText: payload,
    }),
  };
}

/** Thrown by a fenced write whose fence no longer holds: the caller's claim on the run is
 *  gone, so nothing was written. Propagated to the caller (fenced writes are `required`). */
export class CaptureFenceError extends Error {
  constructor(runId: string) {
    super(`capture fence lost for run ${runId}`);
  }
}

/** Ownership predicate a fenced write runs INSIDE its own transaction, before the row is
 *  written; it should lock what it checks (a `select ... for update` on the claim row) so
 *  ownership and persistence are one atomic step. */
export type WriteFence = (tx: Executor) => Promise<boolean>;

/**
 * The settlement seal: a run's terminal status, set by finalizeRun's row update
 * BEFORE it charges the run. A capture fenced by this holds the run row FOR
 * SHARE while it checks, which conflicts with that update's lock, so the two are
 * ordered: a capture that gets the lock first is priced by the charge, and one
 * that waits behind the update sees the terminal status and writes nothing.
 * No capture of a settled run can land through any projection path.
 */
export function runSettlementFence(runId: string): WriteFence {
  return async (tx) => {
    const [row] = await tx
      .select({ status: runs.status })
      .from(runs)
      .where(eq(runs.id, runId))
      .for("share");
    return row !== undefined && (row.status === "queued" || row.status === "running");
  };
}

/** Graph writes are additive and fail-open, and they publish their own org signal, so
 *  they run only after the native event is durable and always outside the write's own
 *  transaction: a graph error can neither roll the native upsert back nor notify a
 *  subscriber before the commit it describes. */
async function writeGraphAfterDurable(input: ProviderEventInput, assignedSeq: number): Promise<void> {
  if (executionGraphEnabled()) {
    await writeExecutionGraph(input, assignedSeq);
  }
}

/** A write whose durability is conditional on `fence` holding at the moment of the write:
 *  the fence and the upsert share one transaction, so a competing claim on the fenced row
 *  either waits behind the lock or has already moved on, and a stale writer cannot land
 *  anything. The frame is published only after the transaction commits. */
async function persistBatchAndPublish(
  inputs: readonly ProviderEventInput[],
  seq: RunSequencer,
  fence?: WriteFence,
): Promise<void> {
  const persist = async (exec: Executor) => {
    const persisted = [];
    for (const input of inputs) {
      const result = input.provider === "t3" && input.eventType === "t3.message.started"
        ? await persistProviderEventIfAbsent(input, seq, exec)
        : await persistFrame(input, seq, exec);
      if (result) persisted.push({ input, ...result });
    }
    return persisted;
  };
  const persisted = fence || inputs.length > 1
    ? await db.transaction(async (tx) => {
        if (fence && !(await fence(tx))) throw new CaptureFenceError(inputs[0]!.runId);
        return persist(tx);
      })
    : await persist(db);
  for (const { input, frame, assignedSeq } of persisted) {
    await writeGraphAfterDurable(input, assignedSeq);
    publishNativeFrame(input.runId, frame);
  }
}

/** Persist one frame (idempotent upsert by native identity) on `exec` and return the frame
 *  to publish with its seq. Graph write and live-push happen in the caller AFTER the persist
 *  has committed, so a subscriber never sees a frame that isn't durable; inside the serial
 *  chain, so frames go out in ascending seq order (the reconnect cursor's guarantee). */
async function persistFrame(
  input: ProviderEventInput,
  seq: RunSequencer,
  exec: Executor,
): Promise<{ frame: ReturnType<typeof makeNativeFrame>; assignedSeq: number }> {
  // Seeded on the SAME connection as the write: a fenced write holds a pooled connection
  // and the claim row's lock, so reaching for a second connection here could exhaust the
  // pool when several first captures overlap.
  if (seq.nextSeq === null) seq.nextSeq = (await highestSeq(input.runId, exec)) + 1;
  const assignedSeq = seq.nextSeq++;

  let payload: string | null = null;
  if (input.payload !== undefined) {
    payload = serializeProviderPayload(input.payload, providerPayloadCapBytes(input));
  }
  await exec
    .insert(providerEvents)
    .values({
      id: input.id,
      runId: input.runId,
      threadId: input.threadId,
      seq: assignedSeq,
      provider: input.provider,
      eventType: input.eventType,
      nativeSessionId: input.nativeSessionId ?? null,
      nativeParentSessionId: input.nativeParentSessionId ?? null,
      nativeMessageId: input.nativeMessageId ?? null,
      nativePartId: input.nativePartId ?? null,
      nativeCallId: input.nativeCallId ?? null,
      payload,
    })
    .onConflictDoUpdate({
      target: providerEvents.id,
      set: {
        seq: assignedSeq,
        provider: input.provider,
        eventType: input.eventType,
        nativeSessionId: input.nativeSessionId ?? null,
        nativeParentSessionId: input.nativeParentSessionId ?? null,
        nativeMessageId: input.nativeMessageId ?? null,
        nativePartId: input.nativePartId ?? null,
        nativeCallId: input.nativeCallId ?? null,
        payload,
        createdAt: sql`now()`,
      },
      // A revision always mints a HIGHER seq (the counter only grows), so this
      // guard is normally true; it stays as defense against a stale write ever
      // arriving after a re-seeded counter.
      setWhere: sql`${providerEvents.seq} < ${assignedSeq}`,
    });

  const frame = makeNativeFrame({
    eventId: input.id,
    seq: assignedSeq,
    provider: input.provider,
    eventType: input.eventType,
    sessionId: input.nativeSessionId ?? null,
    parentSessionId: input.nativeParentSessionId ?? null,
    messageId: input.nativeMessageId ?? null,
    partId: input.nativePartId ?? null,
    callId: input.nativeCallId ?? null,
    payloadText: payload,
  });
  return { frame, assignedSeq };
}
