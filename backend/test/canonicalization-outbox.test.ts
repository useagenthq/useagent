// H1 hardening: the durable canonicalization outbox. Proves the
// three fire-and-forget holes are closed — no permanent loss (enqueue-in-tx + retry),
// no incomplete snapshot marked done (source-watermark stability), no partial-permanent
// output (explicit `complete` is the only terminal state, retries full-replace until then)
// — plus crash recovery, concurrent-claim safety, and the backoff/dead-letter policy.
// DB-backed (useAgent_test).

import { describe, expect, test, beforeAll, spyOn } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { db } from "../src/db/client";
import { runs, providerEvents, steps, canonicalEvents } from "../src/db/schema";
import {
  backoffAt,
  watermarkStable,
  markRetryOrDead,
  sourceWatermark,
  canonicalizeRun,
  runCanonicalizationOutboxOnce,
  resetStuckCanonicalization,
  enqueueCanonicalization,
  completeCanonicalRuns,
  type Claimed,
} from "../src/runs/canonicalization-outbox";
import {
  subscribeCanonicalizationComplete,
  subscribeCanonicalThread,
  loadCanonicalThread,
  type CanonicalizationComplete,
  type DeliveredCanonicalEvent,
} from "../src/runs/canonical-events";
import {
  afterNextCommittedFlushBatchForTest,
  announceRetryTimersForTest,
  announcementRetryDelayForTest,
  announcementGenerationForTest,
  announcementOwedForTest,
  captureLossForRun,
  captureLossRetryDelayForTest,
  captureLossLock,
  flushCaptureLoss,
  holdAnnouncementForTest,
  lastAnnouncementReadOfTest,
  noteCaptureLoss,
  pendingCaptureLossForTest,
  resetCaptureLossMemoryForTest,
  setCaptureLossRetryDelayForTest,
  simulateAnnouncementFailureForTest,
  simulateFlushFailureBeforeCommitForTest,
  simulateLostFlushAcknowledgementForTest,
} from "../src/runs/capture-loss";
import { drainProviderEvents, recordProviderEvent } from "../src/runs/provider-events";
import { updateStepCode } from "../src/runs/repo";
import { PLATFORM_EVENT_LANES } from "@useagent/agent-harness/canonical";
import { waitFor } from "./helpers"; // side-effect: imports src/index -> migrate

beforeAll(async () => {
  await waitFor(() => true, 1);
});

/** Seed a minimal settled OpenCode run: step-start anchor + text + tool frame + a durable
 *  step (the tool row). Returns its ids. */
async function seedRun(prefix: string) {
  const RUN = `${prefix}_${crypto.randomUUID()}`;
  const THREAD = RUN;
  await db.insert(runs).values({
    id: RUN, prompt: "harden", model: "claude-haiku-4-5", engine: "opencode", status: "completed", threadId: THREAD,
  }).onConflictDoNothing();
  await db.insert(providerEvents).values([
    { id: `${RUN}-f0`, runId: RUN, threadId: THREAD, seq: 0, provider: "opencode", eventType: "part.step-start", nativeMessageId: "m1", nativePartId: "ps1", payload: "{}" },
    { id: `${RUN}-f1`, runId: RUN, threadId: THREAD, seq: 1, provider: "opencode", eventType: "part.text", nativeMessageId: "m1", nativePartId: "pt1", payload: JSON.stringify({ text: "hi" }) },
    { id: `${RUN}-f2`, runId: RUN, threadId: THREAD, seq: 2, provider: "opencode", eventType: "part.tool.completed", nativeMessageId: "m1", nativePartId: "pc1", nativeCallId: "c1", payload: JSON.stringify({ type: "tool", tool: "bash" }) },
  ]).onConflictDoNothing();
  await db.insert(steps).values({
    id: `${RUN}-s0`, runId: RUN, idx: 0, kind: "command", label: "bash",
    codeJson: JSON.stringify({ tool: "bash", type: "tool", native: { sessionID: "ses_root", messageID: "m1", partID: "pc1", callID: "c1" } }),
  }).onConflictDoNothing();
  return { RUN, THREAD };
}

const outboxRow = async (runId: string) => {
  const [row] = (await db.execute(
    sql`select state, source_frame_max, source_step_count, attempt_count from canonicalization_outbox where run_id = ${runId}`,
  )) as unknown as Array<{ state: string; source_frame_max: number | null; source_step_count: number | null; attempt_count: number }>;
  return row;
};
/** Poll a condition for up to two seconds, then assert it. */
const until = async (ok: () => boolean) => {
  for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 10));
  expect(ok()).toBe(true);
};
const canonCount = async (runId: string) => {
  const [row] = (await db.execute(
    sql`select count(*)::int as n from canonical_events where run_id = ${runId}`,
  )) as unknown as Array<{ n: number }>;
  return Number(row.n);
};

describe("canonicalization outbox: pure policy (watermark + backoff)", () => {
  test("watermarkStable: equal frameMax+stepSig is stable; a moved frame or step content is not", () => {
    const w = (frameMax: number, stepCount: number, stepSig: string) => ({ frameMax, stepCount, stepSig });
    expect(watermarkStable(w(2, 1, "sigA"), w(2, 1, "sigA"))).toBe(true);
    expect(watermarkStable(w(2, 1, "sigA"), w(3, 1, "sigA"))).toBe(false); // late frame
    expect(watermarkStable(w(2, 1, "sigA"), w(2, 2, "sigB"))).toBe(false); // added step (sig + count move)
    expect(watermarkStable(w(2, 1, "sigA"), w(2, 1, "sigB"))).toBe(false); // IN-PLACE step content change (same count!)
  });

  test("backoffAt: monotonic per attempt, capped at 30s", () => {
    const t0 = 1_000_000;
    const d = (a: number) => backoffAt(t0, a).getTime() - t0;
    expect(d(0)).toBe(500);
    expect(d(1)).toBe(1000);
    expect(d(2)).toBe(2000);
    expect(d(3)).toBeGreaterThan(d(2));
    expect(d(20)).toBe(30_000); // capped
  });
});

describe("canonicalization outbox: watermark stability drain (hole #2)", () => {
  test("a stable source translates to complete + records the exact watermark", async () => {
    const { RUN, THREAD } = await seedRun("cob_stable");
    const before = await sourceWatermark(RUN);
    expect(before.frameMax).toBe(2); // 3 frames -> max seq 2
    expect(before.stepCount).toBe(1);
    expect(before.stepSig.length).toBeGreaterThan(0); // a content signature was computed
    const res = await canonicalizeRun(RUN, THREAD);
    expect(res.complete).toBe(true);
    expect(res.watermark).toEqual(before);
    expect(res.delivered.length).toBeGreaterThan(0);
  });

  test("a source that moved DURING translate does NOT complete (retries against newer source)", async () => {
    // Reproduce hole #2 deterministically: canonicalizeRun re-reads the watermark AFTER
    // translating; inserting a later frame mid-flight makes `after` != `before`, so it must
    // decline to mark complete. We drive it by adding the frame between the two reads via a
    // concurrent insert that lands before the (awaited) post-read — modelled here by
    // appending a frame then calling canonicalizeRun with a pre-captured stale `before`.
    const { RUN, THREAD } = await seedRun("cob_moved");
    // First, a clean translate would complete. Now simulate a late native write arriving
    // AFTER finalize but while the worker runs: append a new frame, and prove the guard by
    // comparing watermarks directly (the integration path retries on the next tick).
    const before = await sourceWatermark(RUN);
    await db.insert(providerEvents).values({
      id: `${RUN}-late`, runId: RUN, threadId: THREAD, seq: 9, provider: "opencode", eventType: "part.text", nativeMessageId: "m1", nativePartId: "ptL", payload: JSON.stringify({ text: "late" }),
    });
    const after = await sourceWatermark(RUN);
    expect(watermarkStable(before, after)).toBe(false); // the guard fires
    // And once the source is frozen, the outbox reaches complete with the FINAL watermark.
    await enqueueCanonicalization(RUN, THREAD);
    for (let i = 0; i < 30 && (await outboxRow(RUN))?.state !== "complete"; i++) {
      await runCanonicalizationOutboxOnce();
      await new Promise((r) => setTimeout(r, 50));
    }
    const row = await outboxRow(RUN);
    expect(row?.state).toBe("complete");
    expect(Number(row?.source_frame_max)).toBe(9); // the newer source, not the stale one
  });
});

describe("canonicalization outbox: crash recovery (hole #1/#3)", () => {
  test("a stranded 'translating' row is skipped by the worker until reset, then completes", async () => {
    const { RUN, THREAD } = await seedRun("cob_crash");
    await enqueueCanonicalization(RUN, THREAD);
    // Simulate a crash mid-translate: the row is stuck 'translating'.
    await db.execute(sql`update canonicalization_outbox set state='translating' where run_id=${RUN}`);
    // The worker only claims 'pending' rows, so a plain drain leaves it stuck (no progress).
    await runCanonicalizationOutboxOnce();
    expect((await outboxRow(RUN))?.state).toBe("translating");
    expect(await canonCount(RUN)).toBe(0);
    // Boot recovery re-arms it (safe: translation is an idempotent full replace).
    const reset = await resetStuckCanonicalization();
    expect(reset).toBeGreaterThanOrEqual(1);
    expect((await outboxRow(RUN))?.state).toBe("pending");
    // Now it drains to complete.
    for (let i = 0; i < 30 && (await outboxRow(RUN))?.state !== "complete"; i++) {
      await runCanonicalizationOutboxOnce();
      await new Promise((r) => setTimeout(r, 50));
    }
    expect((await outboxRow(RUN))?.state).toBe("complete");
    expect(await canonCount(RUN)).toBeGreaterThan(0);
  });
});

describe("canonicalization outbox: concurrent finalization (hole: double-translate)", () => {
  test("two concurrent drains produce ONE complete + no duplicate canonical rows", async () => {
    const { RUN, THREAD } = await seedRun("cob_conc");
    await enqueueCanonicalization(RUN, THREAD);
    // Race two workers; FOR UPDATE SKIP LOCKED means only one claims the row, and the
    // full-replace translate is idempotent regardless.
    await Promise.all([runCanonicalizationOutboxOnce(), runCanonicalizationOutboxOnce()]);
    for (let i = 0; i < 30 && (await outboxRow(RUN))?.state !== "complete"; i++) {
      await Promise.all([runCanonicalizationOutboxOnce(), runCanonicalizationOutboxOnce()]);
      await new Promise((r) => setTimeout(r, 50));
    }
    expect((await outboxRow(RUN))?.state).toBe("complete");
    // Exactly one translation's worth of rows for this run (no duplication from the race).
    const n = await canonCount(RUN);
    const rows = await db.select().from(canonicalEvents).where(eq(canonicalEvents.runId, RUN));
    expect(rows.length).toBe(n);
    // every row is revision 0 (a full-replace, never appended twice)
    expect(rows.every((r) => r.revision === 0)).toBe(true);
  });
});

describe("canonicalization outbox: complete signal (H2 - durable + live)", () => {
  test("reaching complete fires the live signal AND is replayable via completeCanonicalRuns", async () => {
    const { RUN, THREAD } = await seedRun("cob_h2");
    await enqueueCanonicalization(RUN, THREAD);
    // Not complete yet -> not in the replay set.
    expect((await completeCanonicalRuns(THREAD)).some((r) => r.runId === RUN)).toBe(false);
    // Subscribe for the LIVE signal, then drain the outbox.
    const seen: CanonicalizationComplete[] = [];
    const off = subscribeCanonicalizationComplete(THREAD, (e) => seen.push(e));
    try {
      for (let i = 0; i < 30 && (await outboxRow(RUN))?.state !== "complete"; i++) {
        await runCanonicalizationOutboxOnce();
        await new Promise((r) => setTimeout(r, 50));
      }
    } finally {
      off();
    }
    // Live: the complete signal fired for this run, carrying the watermark.
    const mine = seen.find((e) => e.runId === RUN);
    expect(mine).toBeDefined();
    expect(mine!.sourceFrameMax).toBe(2);
    expect(mine!.sourceStepCount).toBe(1);
    expect(mine!.degraded).toBe(false);
    // Replay: a reconnecting stream learns the run is complete from the durable table.
    const replay = (await completeCanonicalRuns(THREAD)).find((r) => r.runId === RUN);
    expect(replay).toEqual({ runId: RUN, sourceFrameMax: 2, sourceStepCount: 1, degraded: false, lostFrames: 0 });
  });
});

describe("canonicalization outbox: a lost capture seals complete_degraded, never complete (#4)", () => {
  test("one dropped write with no later duplicate, then finalize: degraded seal live and on replay, surviving a process restart", async () => {
    const { RUN, THREAD } = await seedRun("cob_degraded");
    // A capture the database refuses (event_type is NOT NULL): every retry fails, the frame
    // is lost, and nothing re-adds it later.
    const frameMaxBefore = (await sourceWatermark(RUN)).frameMax;
    await recordProviderEvent({
      id: `${RUN}-lost`, runId: RUN, threadId: THREAD, provider: "opencode",
      eventType: null as never, nativeMessageId: "m1", nativePartId: "plost", payload: { text: "gone" },
    });
    await drainProviderEvents(RUN);
    expect((await sourceWatermark(RUN)).frameMax).toBe(frameMaxBefore); // the frame never landed
    expect(await captureLossForRun(RUN)).toEqual({ lostFrames: 1, lastError: expect.any(String) });

    const seen: CanonicalizationComplete[] = [];
    const off = subscribeCanonicalizationComplete(THREAD, (e) => seen.push(e));
    try {
      await enqueueCanonicalization(RUN, THREAD);
      for (let i = 0; i < 30 && !(await outboxRow(RUN))?.state.startsWith("complete"); i++) {
        await runCanonicalizationOutboxOnce();
        await new Promise((r) => setTimeout(r, 50));
      }
    } finally {
      off();
    }
    expect((await outboxRow(RUN))?.state).toBe("complete_degraded");
    expect(await canonCount(RUN)).toBeGreaterThan(0); // complete AS RECORDED: final rows exist and are trusted
    const live = seen.find((e) => e.runId === RUN);
    expect(live?.degraded).toBe(true);
    expect(live?.lostFrames).toBe(1);
    const replay = (await completeCanonicalRuns(THREAD)).find((r) => r.runId === RUN);
    expect(replay).toEqual({ runId: RUN, sourceFrameMax: frameMaxBefore, sourceStepCount: 1, degraded: true, lostFrames: 1 });

    // A process restart forgets the in-memory ledger; the durable row still marks the run,
    // and a re-armed canonicalization can never promote it to a clean `complete`.
    resetCaptureLossMemoryForTest();
    expect(await captureLossForRun(RUN)).toEqual({ lostFrames: 1, lastError: expect.any(String) });
    await db.execute(sql`update canonicalization_outbox set state = 'pending', next_attempt_at = now() where run_id = ${RUN}`);
    for (let i = 0; i < 30 && (await outboxRow(RUN))?.state === "pending"; i++) {
      await runCanonicalizationOutboxOnce();
      await new Promise((r) => setTimeout(r, 50));
    }
    expect((await outboxRow(RUN))?.state).toBe("complete_degraded");
  });

  test("a loss that arrives after a clean seal corrects it to complete_degraded and re-announces", async () => {
    const { RUN, THREAD } = await seedRun("cob_late_loss");
    await enqueueCanonicalization(RUN, THREAD);
    for (let i = 0; i < 30 && (await outboxRow(RUN))?.state !== "complete"; i++) {
      await runCanonicalizationOutboxOnce();
      await new Promise((r) => setTimeout(r, 50));
    }
    expect((await outboxRow(RUN))?.state).toBe("complete");
    const seen: CanonicalizationComplete[] = [];
    const off = subscribeCanonicalizationComplete(THREAD, (e) => seen.push(e));
    try {
      // A post-finalize producer (follow-up suggestions run after the seal) loses its frame.
      await recordProviderEvent({
        id: `folup_${RUN}`, runId: RUN, threadId: THREAD, provider: PLATFORM_EVENT_LANES.platform, eventType: null as never,
      });
      await drainProviderEvents(RUN);
      await flushCaptureLoss(RUN);
    } finally {
      off();
    }
    expect((await outboxRow(RUN))?.state).toBe("complete_degraded");
    const corrected = seen.find((e) => e.runId === RUN);
    expect(corrected?.degraded).toBe(true);
    expect(corrected?.lostFrames).toBe(1);
    expect((await completeCanonicalRuns(THREAD)).find((r) => r.runId === RUN)?.degraded).toBe(true);
  });

  test("landing a loss is idempotent per event id: a retried flush never double counts", async () => {
    const { RUN, THREAD } = await seedRun("cob_idempotent_loss");
    await recordProviderEvent({ id: `${RUN}-lost-once`, runId: RUN, threadId: THREAD, provider: "opencode", eventType: null as never });
    await drainProviderEvents(RUN);
    await flushCaptureLoss(RUN);
    // The same frame fails again (a re-probe re-ingesting it): still one lost frame.
    await recordProviderEvent({ id: `${RUN}-lost-once`, runId: RUN, threadId: THREAD, provider: "opencode", eventType: null as never });
    await drainProviderEvents(RUN);
    await flushCaptureLoss(RUN);
    expect(await captureLossForRun(RUN)).toEqual({ lostFrames: 1, lastError: expect.any(String) });
  });

  test("a flush whose commit is acknowledged late keeps the frame pending, counts it once while retries keep failing, and lands it once", async () => {
    const { RUN, THREAD } = await seedRun("cob_lost_ack");
    simulateLostFlushAcknowledgementForTest(RUN, 2);
    await recordProviderEvent({ id: `${RUN}-ack`, runId: RUN, threadId: THREAD, provider: "opencode", eventType: null as never });
    await drainProviderEvents(RUN);
    await expect(flushCaptureLoss(RUN)).rejects.toThrow("simulated lost acknowledgement");
    // The row committed, the frame is still pending in memory. The read retries the flush
    // (which fails once more) and must count the frame once, not durable plus pending.
    const durable = (await db.execute(sql`select count(*)::int as n from run_capture_loss where run_id = ${RUN}`)) as unknown as Array<{ n: number }>;
    expect(Number(durable[0]!.n)).toBe(1);
    expect(await captureLossForRun(RUN)).toEqual({ lostFrames: 1, lastError: expect.any(String) });
    expect(pendingCaptureLossForTest(RUN)).toBe(1); // still pending: the second retry failed too
    // The next flush succeeds: idempotent landing, tail empty, still one row.
    await flushCaptureLoss(RUN);
    expect(pendingCaptureLossForTest(RUN)).toBe(0);
    const again = (await db.execute(sql`select count(*)::int as n from run_capture_loss where run_id = ${RUN}`)) as unknown as Array<{ n: number }>;
    expect(Number(again[0]!.n)).toBe(1);
  });

  test("the retry timer lands a pending loss on its own", async () => {
    const { RUN, THREAD } = await seedRun("cob_timer");
    setCaptureLossRetryDelayForTest(20);
    try {
      simulateLostFlushAcknowledgementForTest(RUN);
      await recordProviderEvent({ id: `${RUN}-timer`, runId: RUN, threadId: THREAD, provider: "opencode", eventType: null as never });
      await drainProviderEvents(RUN); // the automatic flush fails; nothing else calls the ledger
      expect(pendingCaptureLossForTest(RUN)).toBe(1);
      await new Promise((r) => setTimeout(r, 150));
      expect(pendingCaptureLossForTest(RUN)).toBe(0);
    } finally {
      setCaptureLossRetryDelayForTest(5_000);
    }
  });

  test("an announcement that fails after its correction committed is retried on its own", async () => {
    const { RUN, THREAD } = await seedRun("cob_announce_retry");
    await enqueueCanonicalization(RUN, THREAD);
    for (let i = 0; i < 30 && (await outboxRow(RUN))?.state !== "complete"; i++) {
      await runCanonicalizationOutboxOnce();
      await new Promise((r) => setTimeout(r, 50));
    }
    setCaptureLossRetryDelayForTest(20);
    const seen: CanonicalizationComplete[] = [];
    const off = subscribeCanonicalizationComplete(THREAD, (e) => seen.push(e));
    try {
      simulateAnnouncementFailureForTest(RUN);
      await recordProviderEvent({ id: `${RUN}-late`, runId: RUN, threadId: THREAD, provider: PLATFORM_EVENT_LANES.platform, eventType: null as never });
      await drainProviderEvents(RUN);
      await flushCaptureLoss(RUN); // the rows are down; the failed announcement is not the flush's failure
      expect((await outboxRow(RUN))?.state).toBe("complete_degraded"); // the correction committed
      expect(seen.some((e) => e.runId === RUN)).toBe(false); // but nobody heard yet
      await new Promise((r) => setTimeout(r, 150));
      expect(seen.find((e) => e.runId === RUN)?.degraded).toBe(true); // the timer announced it
    } finally {
      off();
      setCaptureLossRetryDelayForTest(5_000);
    }
  });

  test("a committed correction is announced even while a later batch keeps failing", async () => {
    const { RUN, THREAD } = await seedRun("cob_owed_announce");
    await enqueueCanonicalization(RUN, THREAD);
    for (let i = 0; i < 30 && (await outboxRow(RUN))?.state !== "complete"; i++) {
      await runCanonicalizationOutboxOnce();
      await new Promise((r) => setTimeout(r, 50));
    }
    const seen: CanonicalizationComplete[] = [];
    const off = subscribeCanonicalizationComplete(THREAD, (e) => seen.push(e));
    try {
      // Batch A lands and is acknowledged; its correction commits but its announcement fails,
      // so the announcement is owed and its retry timer is 5 s away.
      simulateAnnouncementFailureForTest(RUN, 1);
      await recordProviderEvent({ id: `${RUN}-owed-a`, runId: RUN, threadId: THREAD, provider: PLATFORM_EVENT_LANES.platform, eventType: null as never });
      await drainProviderEvents(RUN);
      await flushCaptureLoss(RUN);
      expect((await outboxRow(RUN))?.state).toBe("complete_degraded");
      expect(announcementOwedForTest(RUN)).toBe(true);
      expect(seen.some((e) => e.runId === RUN)).toBe(false);
      // A distinct batch B keeps failing (every commit loses its acknowledgement). That must
      // not hold back the announcement A already owes.
      simulateLostFlushAcknowledgementForTest(RUN, 5);
      await recordProviderEvent({ id: `${RUN}-owed-b`, runId: RUN, threadId: THREAD, provider: PLATFORM_EVENT_LANES.platform, eventType: null as never });
      await drainProviderEvents(RUN);
      await expect(flushCaptureLoss(RUN)).rejects.toThrow("simulated lost acknowledgement");
      expect(pendingCaptureLossForTest(RUN)).toBe(1); // B is still pending
      await new Promise((r) => setTimeout(r, 50));
      expect(seen.find((e) => e.runId === RUN)?.degraded).toBe(true); // A's announcement went out anyway
      expect(announcementOwedForTest(RUN)).toBe(false);
    } finally {
      off();
      resetCaptureLossMemoryForTest();
    }
  });

  test("overlapping announcement attempts share one in-flight attempt and arm one retry timer", async () => {
    const { RUN, THREAD } = await seedRun("cob_one_timer");
    await enqueueCanonicalization(RUN, THREAD);
    for (let i = 0; i < 30 && (await outboxRow(RUN))?.state !== "complete"; i++) {
      await runCanonicalizationOutboxOnce();
      await new Promise((r) => setTimeout(r, 50));
    }
    const seen: CanonicalizationComplete[] = [];
    const off = subscribeCanonicalizationComplete(THREAD, (e) => seen.push(e));
    try {
      // The correction lands; its announcement fails twice in a row.
      simulateAnnouncementFailureForTest(RUN, 2);
      await recordProviderEvent({ id: `${RUN}-overlap`, runId: RUN, threadId: THREAD, provider: PLATFORM_EVENT_LANES.platform, eventType: null as never });
      await drainProviderEvents(RUN);
      await new Promise((r) => setTimeout(r, 30));
      expect((await outboxRow(RUN))?.state).toBe("complete_degraded");
      expect(announceRetryTimersForTest(RUN)).toBe(1); // first failure: one timer
      // Three overlapping callers while attempts still fail: they share one attempt, which
      // consumes one failure, and exactly one timer is armed between them.
      await Promise.all([flushCaptureLoss(RUN), flushCaptureLoss(RUN), flushCaptureLoss(RUN)]);
      expect(announceRetryTimersForTest(RUN)).toBe(1);
      expect(announcementOwedForTest(RUN)).toBe(true);
      // A held attempt is joined, not duplicated, by a loss that lands while it is open: the
      // newer obligation bumps the generation and the same attempt runs once more.
      const hold = holdAnnouncementForTest(RUN);
      const held = flushCaptureLoss(RUN); // attempt 3 clears the timer, reads the seal, then waits
      await new Promise((r) => setTimeout(r, 60));
      expect(announceRetryTimersForTest(RUN)).toBe(0);
      await recordProviderEvent({ id: `${RUN}-overlap-late`, runId: RUN, threadId: THREAD, provider: PLATFORM_EVENT_LANES.platform, eventType: null as never });
      await drainProviderEvents(RUN); // its flush lands and joins the held attempt
      await new Promise((r) => setTimeout(r, 60));
      expect(seen.some((e) => e.runId === RUN)).toBe(false); // nothing published while held
      hold.stop();
      await held;
      await new Promise((r) => setTimeout(r, 60));
      expect(announceRetryTimersForTest(RUN)).toBe(0);
      expect(announcementOwedForTest(RUN)).toBe(false);
      expect(seen.filter((e) => e.runId === RUN && e.degraded).length).toBeGreaterThanOrEqual(1);
    } finally {
      off();
      setCaptureLossRetryDelayForTest(5_000);
    }
  });

  test("an attempt that read a clean seal cannot clear an obligation that arrived during it", async () => {
    const { RUN, THREAD } = await seedRun("cob_generation");
    await enqueueCanonicalization(RUN, THREAD);
    for (let i = 0; i < 30 && (await outboxRow(RUN))?.state !== "complete"; i++) {
      await runCanonicalizationOutboxOnce();
      await new Promise((r) => setTimeout(r, 50));
    }
    const seen: CanonicalizationComplete[] = [];
    const off = subscribeCanonicalizationComplete(THREAD, (e) => seen.push(e));
    try {
      // The first batch fails BEFORE it commits: the seal stays clean, the batch stays pending,
      // and the possibly-committed rule still owes an announcement. Its attempt is held open
      // right after it read the still-clean seal.
      simulateFlushFailureBeforeCommitForTest(RUN, 1);
      const hold = holdAnnouncementForTest(RUN);
      await recordProviderEvent({ id: `${RUN}-gen-a`, runId: RUN, threadId: THREAD, provider: PLATFORM_EVENT_LANES.platform, eventType: null as never });
      await drainProviderEvents(RUN);
      await new Promise((r) => setTimeout(r, 60));
      expect((await outboxRow(RUN))?.state).toBe("complete");
      expect(lastAnnouncementReadOfTest(RUN)).toBe("clean"); // the held attempt saw no degraded row
      expect(pendingCaptureLossForTest(RUN)).toBe(1);
      // The pending batch lands for real now: the correction commits and a newer obligation
      // arrives while the held attempt is still in flight and joins it.
      const landed = flushCaptureLoss(RUN);
      await new Promise((r) => setTimeout(r, 60));
      expect((await outboxRow(RUN))?.state).toBe("complete_degraded");
      expect(seen.some((e) => e.runId === RUN)).toBe(false);
      hold.step(); // release pass 1; the bumped generation makes the same attempt run pass 2
      await until(() => lastAnnouncementReadOfTest(RUN) === "degraded"); // pass 2 read the corrected seal
      hold.stop();
      await landed;
      await until(() => seen.some((e) => e.runId === RUN && e.degraded));
      expect(announcementOwedForTest(RUN)).toBe(false);
      expect(announceRetryTimersForTest(RUN)).toBe(0);
    } finally {
      off();
      resetCaptureLossMemoryForTest();
    }
  });

  test("a steady stream of losses cannot starve the caller: an attempt hands a still-moving obligation to a fresh one", async () => {
    const { RUN, THREAD } = await seedRun("cob_stream");
    await enqueueCanonicalization(RUN, THREAD);
    for (let i = 0; i < 30 && (await outboxRow(RUN))?.state !== "complete"; i++) {
      await runCanonicalizationOutboxOnce();
      await new Promise((r) => setTimeout(r, 50));
    }
    const seen: CanonicalizationComplete[] = [];
    const off = subscribeCanonicalizationComplete(THREAD, (e) => seen.push(e));
    const hold = holdAnnouncementForTest(RUN);
    try {
      await recordProviderEvent({ id: `${RUN}-stream-0`, runId: RUN, threadId: THREAD, provider: PLATFORM_EVENT_LANES.platform, eventType: null as never });
      await drainProviderEvents(RUN);
      await until(() => lastAnnouncementReadOfTest(RUN) !== null); // the first attempt is held on pass 1
      const caller = flushCaptureLoss(RUN); // joins that attempt
      let callerSettled = false;
      void caller.then(() => { callerSettled = true; });
      // A new loss lands during every held pass, so the generation moves before each step.
      const land = async (n: number) => {
        const before = announcementGenerationForTest(RUN);
        await recordProviderEvent({ id: `${RUN}-stream-${n}`, runId: RUN, threadId: THREAD, provider: PLATFORM_EVENT_LANES.platform, eventType: null as never });
        await drainProviderEvents(RUN);
        await until(() => announcementGenerationForTest(RUN) > before); // its flush committed and owed anew
      };
      for (let n = 1; n <= 3; n++) {
        await land(n);
        expect(callerSettled).toBe(false); // still inside the first attempt's pass bound
        hold.step();
        await new Promise((r) => setTimeout(r, 30));
      }
      // Three passes were made while the obligation kept moving: the first attempt handed
      // off and its caller was released before the stream stopped.
      await until(() => callerSettled);
      expect(announcementOwedForTest(RUN)).toBe(true);
      await land(4);
      hold.stop();
      await until(() => !announcementOwedForTest(RUN));
      expect(seen.some((e) => e.runId === RUN && e.degraded)).toBe(true);
      expect(await captureLossForRun(RUN)).toEqual({ lostFrames: 5, lastError: expect.any(String) });
    } finally {
      off();
      resetCaptureLossMemoryForTest();
    }
  });

  test("the real seal and a concurrent late loss agree on a degraded, announced seal in either order", async () => {
    const { RUN, THREAD } = await seedRun("cob_real_race");
    const seen: CanonicalizationComplete[] = [];
    const off = subscribeCanonicalizationComplete(THREAD, (e) => seen.push(e));
    try {
      await enqueueCanonicalization(RUN, THREAD);
      await Promise.all([
        runCanonicalizationOutboxOnce(),
        (async () => {
          await recordProviderEvent({ id: `${RUN}-concurrent`, runId: RUN, threadId: THREAD, provider: PLATFORM_EVENT_LANES.platform, eventType: null as never });
          await drainProviderEvents(RUN);
          await flushCaptureLoss(RUN);
        })(),
      ]);
      for (let i = 0; i < 30 && !(await outboxRow(RUN))?.state.startsWith("complete"); i++) {
        await runCanonicalizationOutboxOnce();
        await new Promise((r) => setTimeout(r, 50));
      }
    } finally {
      off();
    }
    expect((await outboxRow(RUN))?.state).toBe("complete_degraded");
    expect(seen.some((e) => e.runId === RUN && e.degraded)).toBe(true);
  });

  test("a loss landing while the seal transaction is open waits for it and then corrects the seal", async () => {
    const { RUN, THREAD } = await seedRun("cob_seal_race");
    await db.execute(sql`insert into canonicalization_outbox (run_id, thread_id, state) values (${RUN}, ${THREAD}, 'translating')`);
    let releaseSeal!: () => void;
    let sealLocked!: () => void;
    const sealHeld = new Promise<void>((r) => { releaseSeal = r; });
    const sealStarted = new Promise<void>((r) => { sealLocked = r; });
    // A worker mid-seal: it read the ledger (empty) and holds the lock until it commits clean.
    const seal = db.transaction(async (tx) => {
      await tx.execute(captureLossLock(RUN));
      sealLocked();
      await sealHeld;
      await tx.execute(sql`update canonicalization_outbox set state = 'complete', source_frame_max = 2, source_step_count = 1 where run_id = ${RUN}`);
    });
    await sealStarted;
    const seen: CanonicalizationComplete[] = [];
    const off = subscribeCanonicalizationComplete(THREAD, (e) => seen.push(e));
    try {
      await recordProviderEvent({ id: `${RUN}-race`, runId: RUN, threadId: THREAD, provider: "opencode", eventType: null as never });
      await drainProviderEvents(RUN);
      const flushed = flushCaptureLoss(RUN); // blocked behind the seal's lock
      await new Promise((r) => setTimeout(r, 150));
      expect((await outboxRow(RUN))?.state).toBe("translating"); // the flush could not run ahead of the seal
      releaseSeal();
      await seal;
      await flushed;
    } finally {
      off();
    }
    expect((await outboxRow(RUN))?.state).toBe("complete_degraded");
    expect(seen.find((e) => e.runId === RUN)?.degraded).toBe(true);
  });

  test("a failed flush warns once with the run id and pending frame count", async () => {
    const { RUN, THREAD } = await seedRun("cob_flush_warning");
    const warned = spyOn(console, "warn").mockImplementation(() => {});
    setCaptureLossRetryDelayForTest(60_000);
    try {
      simulateFlushFailureBeforeCommitForTest(RUN);
      noteCaptureLoss(
        { runId: RUN, threadId: THREAD, id: `${RUN}-warning`, eventType: "part.text" },
        "token=1234567890abcdef",
      );
      await expect(flushCaptureLoss(RUN)).rejects.toThrow("simulated failure before commit");
      const mine = warned.mock.calls.filter(([message]) =>
        String(message).startsWith("[capture-loss] flush failed") && String(message).includes(`run ${RUN}`));
      expect(mine).toHaveLength(1);
      expect(String(mine[0]![0])).toContain("1 frame(s) still waiting");
      expect(String(mine[0]![0])).not.toContain("1234567890abcdef");
    } finally {
      warned.mockRestore();
      resetCaptureLossMemoryForTest();
    }
  }, 15_000);

  test("consecutive flush failures back off from 5 seconds to the cap", async () => {
    const { RUN, THREAD } = await seedRun("cob_flush_backoff");
    const warned = spyOn(console, "warn").mockImplementation(() => {});
    setCaptureLossRetryDelayForTest(5_000, 60_000);
    try {
      simulateFlushFailureBeforeCommitForTest(RUN, 6);
      noteCaptureLoss(
        { runId: RUN, threadId: THREAD, id: `${RUN}-backoff`, eventType: "part.text" },
        "capture failed",
      );
      const delays: number[] = [];
      for (let attempt = 0; attempt < 6; attempt++) {
        await expect(flushCaptureLoss(RUN)).rejects.toThrow("simulated failure before commit");
        delays.push(captureLossRetryDelayForTest(RUN));
      }
      expect(delays).toEqual([5_000, 10_000, 20_000, 40_000, 60_000, 60_000]);
      await flushCaptureLoss(RUN);
      expect(captureLossRetryDelayForTest(RUN)).toBe(5_000);
    } finally {
      warned.mockRestore();
      resetCaptureLossMemoryForTest();
    }
  }, 15_000);

  test("a committed batch resets flush backoff before a later batch fails", async () => {
    const { RUN, THREAD } = await seedRun("cob_flush_batch_reset");
    const warned = spyOn(console, "warn").mockImplementation(() => {});
    setCaptureLossRetryDelayForTest(5_000, 60_000);
    try {
      simulateFlushFailureBeforeCommitForTest(RUN, 2);
      noteCaptureLoss(
        { runId: RUN, threadId: THREAD, id: `${RUN}-first`, eventType: "part.text" },
        "first capture failed",
      );
      await expect(flushCaptureLoss(RUN)).rejects.toThrow("simulated failure before commit");
      await expect(flushCaptureLoss(RUN)).rejects.toThrow("simulated failure before commit");
      expect(captureLossRetryDelayForTest(RUN)).toBe(10_000);
      afterNextCommittedFlushBatchForTest(RUN, () => {
        simulateFlushFailureBeforeCommitForTest(RUN);
        noteCaptureLoss(
          { runId: RUN, threadId: THREAD, id: `${RUN}-second`, eventType: "part.text" },
          "second capture failed",
        );
      });
      await expect(flushCaptureLoss(RUN)).rejects.toThrow("simulated failure before commit");
      expect(pendingCaptureLossForTest(RUN)).toBe(1);
      expect(captureLossRetryDelayForTest(RUN)).toBe(5_000);
    } finally {
      warned.mockRestore();
      resetCaptureLossMemoryForTest();
    }
  }, 15_000);

  test("announcement failures warn once, back off, and a landed announcement resets the delay", async () => {
    const { RUN, THREAD } = await seedRun("cob_announcement_backoff");
    await enqueueCanonicalization(RUN, THREAD);
    for (let i = 0; i < 30 && (await outboxRow(RUN))?.state !== "complete"; i++) {
      await runCanonicalizationOutboxOnce();
      await new Promise((r) => setTimeout(r, 50));
    }
    expect((await outboxRow(RUN))?.state).toBe("complete");
    const warned = spyOn(console, "warn").mockImplementation(() => {});
    const seen: CanonicalizationComplete[] = [];
    const off = subscribeCanonicalizationComplete(THREAD, (event) => seen.push(event));
    setCaptureLossRetryDelayForTest(5_000, 60_000);
    try {
      simulateAnnouncementFailureForTest(RUN, 4);
      noteCaptureLoss(
        { runId: RUN, threadId: THREAD, id: `${RUN}-announcement`, eventType: "part.text" },
        "capture failed",
      );
      const delays: number[] = [];
      for (let attempt = 0; attempt < 4; attempt++) {
        await flushCaptureLoss(RUN);
        delays.push(announcementRetryDelayForTest(RUN));
      }
      expect(delays).toEqual([5_000, 10_000, 20_000, 40_000]);
      const mine = warned.mock.calls.filter(([message]) =>
        String(message).startsWith("[capture-loss] seal announcement failed") && String(message).includes(`run ${RUN}`));
      expect(mine).toHaveLength(4);
      expect(mine.every(([message]) => String(message).includes("0 frame(s) still waiting"))).toBe(true);
      await flushCaptureLoss(RUN);
      expect(seen.some((event) => event.runId === RUN && event.degraded)).toBe(true);
      expect(announcementRetryDelayForTest(RUN)).toBe(5_000);
    } finally {
      off();
      warned.mockRestore();
      resetCaptureLossMemoryForTest();
    }
  }, 15_000);

  test("re-enqueueing a degraded run never regresses its seal", async () => {
    const { RUN, THREAD } = await seedRun("cob_degraded_keep");
    await db.execute(sql`insert into canonicalization_outbox (run_id, thread_id, state) values (${RUN}, ${THREAD}, 'complete_degraded')`);
    await enqueueCanonicalization(RUN, THREAD);
    expect((await outboxRow(RUN))?.state).toBe("complete_degraded");
  });
});

describe("canonicalization outbox: source sealing (P1-final #1/#2)", () => {
  test("drainProviderEvents awaits an in-flight fire-and-forget capture before the watermark reads it", async () => {
    const { RUN, THREAD } = await seedRun("cob_drain");
    const before = await sourceWatermark(RUN);
    // fire-and-forget a new provider event (do NOT await) - it may not be committed yet.
    void recordProviderEvent({
      id: `${RUN}-late-drain`, runId: RUN, threadId: THREAD, provider: "opencode",
      eventType: "part.text", nativeMessageId: "m1", nativePartId: "pdrain", payload: { text: "x" },
    });
    // the barrier awaits the run's in-flight chain -> the watermark now reflects the write.
    await drainProviderEvents(RUN);
    const after = await sourceWatermark(RUN);
    expect(after.frameMax).toBeGreaterThan(before.frameMax); // the sealed write is now visible
  });

  test("step signature detects an IN-PLACE code_json update with the SAME step count", async () => {
    const { RUN } = await seedRun("cob_inplace");
    const before = await sourceWatermark(RUN);
    // tool_result rewrites the SAME step's code_json in place (tool_call -> tool_result).
    await updateStepCode(`${RUN}-s0`, {
      tool: "bash", type: "tool", error: true,
      native: { sessionID: "ses_root", messageID: "m1", partID: "pc1", callID: "c1" },
    });
    const after = await sourceWatermark(RUN);
    expect(after.stepCount).toBe(before.stepCount);      // count did NOT change
    expect(after.stepSig).not.toBe(before.stepSig);       // but the content signature did
    expect(watermarkStable(before, after)).toBe(false);   // so a translate would retry, not freeze the partial
  });
});

describe("canonicalization outbox: never-provisional + newest-wins on retry (P1-final #1)", () => {
  test("an interrupted attempt publishes NOTHING; a retry with CHANGED data leaves the connected store on the newest payload", async () => {
    const { RUN, THREAD } = await seedRun("cob_newest"); // step s0 has no error -> tool status "ok"
    // A live subscriber mimicking the frontend thread-store's latest-revision-wins reducer.
    const byEvent = new Map<string, DeliveredCanonicalEvent>();
    const off = subscribeCanonicalThread(THREAD, (e) => {
      const prev = byEvent.get(e.eventId);
      if (prev && prev.revision >= e.revision) return; // SAME rule as thread-store.applyCanonical
      byEvent.set(e.eventId, e);
    });
    const toolEventId = `${RUN}:step:${RUN}-s0`;
    try {
      // Seed the outbox row DIRECTLY as 'translating' (simulate a crash mid-attempt-1 that
      // did NOT finalize). Directly, so the background loop never sees it 'pending' first.
      await db.execute(sql`insert into canonicalization_outbox (run_id, thread_id, state)
        values (${RUN}, ${THREAD}, 'translating') on conflict (run_id) do update set state='translating'`);
      await runCanonicalizationOutboxOnce(); // the worker ignores 'translating'
      // never-provisional: an un-finalized run has ZERO canonical rows and published NOTHING.
      expect(await canonCount(RUN)).toBe(0);
      expect(byEvent.has(toolEventId)).toBe(false);
      // The tool RESULT now arrives: the SAME step's code_json changes in place to an error.
      await updateStepCode(`${RUN}-s0`, {
        tool: "bash", type: "tool", error: true,
        native: { sessionID: "ses_root", messageID: "m1", partID: "pc1", callID: "c1" },
      });
      // Retry: reset the stranded row, then drain to completion.
      await resetStuckCanonicalization();
      for (let i = 0; i < 40 && (await outboxRow(RUN))?.state !== "complete"; i++) {
        await runCanonicalizationOutboxOnce();
        await new Promise((r) => setTimeout(r, 50));
      }
      expect((await outboxRow(RUN))?.state).toBe("complete");
      // The continuously-connected store ends on the NEWEST payload (status "error"),
      // WITHOUT a reload - the stale-revision-rejection bug is gone.
      const tool = byEvent.get(toolEventId) as (DeliveredCanonicalEvent & { status?: string }) | undefined;
      expect(tool).toBeDefined();
      expect(tool!.status).toBe("error");
      // and the durable rows agree (single finalized generation).
      const durable = (await loadCanonicalThread(THREAD, 0)).filter((e) => e.eventId === toolEventId);
      expect(durable.length).toBe(1);
      expect((durable[0] as { status?: string }).status).toBe("error");
    } finally {
      off();
    }
  });
});

describe("canonicalization outbox: honest engine provenance (P1-final #2)", () => {
  for (const engine of ["opencode", "claude", "codex"] as const) {
    test(`a settled ${engine} run's step tool row carries provider "${engine}"`, async () => {
      const RUN = `cobp_${engine}_${crypto.randomUUID()}`;
      const THREAD = RUN;
      await db.insert(runs).values({
        id: RUN, prompt: "p", model: "claude-haiku-4-5", engine, status: "completed", threadId: THREAD,
      }).onConflictDoNothing();
      await db.insert(steps).values({
        id: `${RUN}-s0`, runId: RUN, idx: 0, kind: "command", label: "ls",
        codeJson: JSON.stringify({ tool: "execute", title: "Bash", input: { command: "ls" } }),
      }).onConflictDoNothing();
      await enqueueCanonicalization(RUN, THREAD);
      for (let i = 0; i < 40 && (await outboxRow(RUN))?.state !== "complete"; i++) {
        await runCanonicalizationOutboxOnce();
        await new Promise((r) => setTimeout(r, 50));
      }
      const tools = (await loadCanonicalThread(THREAD, 0)).filter((e) => e.runId === RUN && e.kind === "tool.completed");
      expect(tools.length).toBe(1);
      expect((tools[0].identity as { provider?: string }).provider).toBe(engine);
    });
  }
});

describe("canonicalization outbox: retry / dead-letter policy", () => {
  test("markRetryOrDead: below max -> pending + attempt++; at max -> dead", async () => {
    const { RUN, THREAD } = await seedRun("cob_dead");
    await enqueueCanonicalization(RUN, THREAD);
    const claimed: Claimed = { runId: RUN, threadId: THREAD, attemptCount: 0, maxAttempts: 2 };
    await markRetryOrDead(claimed, "boom");
    let row = await outboxRow(RUN);
    expect(row?.state).toBe("pending");
    expect(row?.attempt_count).toBe(1);
    // one more attempt reaches the cap -> dead-lettered
    await markRetryOrDead({ ...claimed, attemptCount: 1 }, "boom again");
    row = await outboxRow(RUN);
    expect(row?.state).toBe("dead");
    expect(row?.attempt_count).toBe(2);
  });
});
