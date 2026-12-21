import { providerSupportsSnapshots, SandboxNotFoundError } from "@useagent/sandbox-contract";
import { getThreadSandbox, setRunSandbox } from "../runs/repo";
import { sandboxProviderKind, type SandboxHandle } from "../sandboxes/provider";
import { parseRepoRef } from "../github/repo-ref";
import {
  dbRepoSnapshotStore,
  lookupRepoSnapshot,
  provisionWithRepoSnapshotFallback,
  type RepoSnapshotRecord,
  type RepoSnapshotStore,
} from "../sandboxes/repo-snapshots";
import { runtimeRunSnapshot } from "./runtime-snapshot";
import { claimCubeWarmSandbox } from "../sandboxes/cube-warm-pool";
import {
  providerGatewaySandboxIsCurrent,
  providerGatewaySandboxLabels,
} from "../provider-gateway/sandbox-config";
import { RUN_TIMING_OUTCOMES, RUN_TIMING_STAGES } from "../runs/run-timing";
import { persistSandboxBeforeExecution } from "./util";
import type { EngineRunContext } from "./types";
import {
  forgetLiveThreadSandbox,
  getLiveThreadSandbox,
  rememberLiveThreadSandbox,
} from "./sandbox-runtime";
import {
  assertSandboxResources,
  resolveSandboxResourceTarget,
  sandboxMeetsResourceTarget,
} from "./daytona-resources";
import { assertExpectedSandboxBinding, ExpectedSandboxMismatchError, bindingRecord, resolveSandboxBindingForRun, resolveSandboxBindingForSandbox, resolveSandboxBindingForThread, type SandboxBinding } from "../sandboxes/binding";
import { provisionSandbox } from "./sandbox-provision";
import { noteLostWorkspace } from "./workspace-continuity";
import { awaitWithSignal } from "../util/abortable-operation";

export interface ThreadSandboxLease {
  readonly sandbox: SandboxHandle;
  readonly binding: SandboxBinding;
  readonly reused: boolean;
  readonly retained: boolean;
  readonly releaseAfterRun: boolean;
  readonly repoSnapshot?: {
    readonly record: RepoSnapshotRecord | null;
    readonly restorationFailure: string | null;
  };
}

export interface ThreadSandboxOptions {
  readonly snapshot: string;
  readonly chip: string;
  readonly warmPool?: string | false;
  readonly labels?: Readonly<Record<string, string>>;
  readonly requiredLabels?: Readonly<Record<string, string>>;
  /** Filled by acquisition from deployment policy before retained reuse. */
  readonly minimumResources?: ReturnType<typeof resolveSandboxResourceTarget>;
  /** A retained sandbox is up: the turn may issue its read-only checks now,
   * alongside the credential check that still decides whether it is used. */
  readonly onRetainedStarted?: (sandbox: SandboxHandle, binding: SandboxBinding) => void;
}

/**
 * The template a NEW sandbox starts from: a personal computer's own snapshot;
 * the caller's snapshot on the deployment's default provider; and, when the
 * binding is a member's preferred provider, that provider's own runtime
 * template, since the default provider's template name means nothing there.
 */
export function snapshotForBinding(
  binding: SandboxBinding,
  snapshot: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  if (binding.credential === "user") return binding.snapshot ?? "";
  return binding.kind === sandboxProviderKind(env) ? snapshot : runtimeRunSnapshot(env, binding.kind);
}

export function sandboxHasRequiredLabels(
  sandbox: Pick<SandboxHandle, "labels">,
  required: Readonly<Record<string, string>> | undefined,
): boolean {
  if (!required) return true;
  return Object.entries(required).every(([name, value]) => sandbox.labels?.[name] === value);
}

function hasSelectedPullRequestResource(ctx: EngineRunContext): boolean {
  const selectedRepos = new Set(
    (ctx.repos ?? []).map((entry) => parseRepoRef(entry).repo.toLowerCase()),
  );
  if (selectedRepos.size === 0) return false;
  return (ctx.resolvedResources ?? []).some(
    (resource) =>
      resource.kind === "code.change" &&
      resource.provider === "github" &&
      resource.locator.type === "github.pull_request" &&
      selectedRepos.has(resource.locator.repository.toLowerCase()),
  );
}

const TRANSITIONAL_SANDBOX_STATES: ReadonlySet<string> = new Set([
  "pending",
  "starting",
  "stopping",
  "archiving",
  "restoring",
  "creating",
  "resizing",
  "pulling_snapshot",
  "pending_build",
  "building_snapshot",
  "snapshotting",
  "forking",
  "pausing",
  "resuming",
]);
const TERMINAL_SANDBOX_STATES: ReadonlySet<string> = new Set([
  "error",
  "build_failed",
  "destroyed",
  "destroying",
  "unknown",
]);
const RETAINED_SANDBOX_SETTLE_TIMEOUT_MS = 60_000;
const RETAINED_SANDBOX_POLL_INTERVAL_MS = 1_000;
const RETAINED_SANDBOX_READ_DEADLINE = Symbol("retained sandbox read deadline");

function readableSandboxState(state: string | undefined): string {
  return state?.replaceAll("_", " ") || "unknown";
}

function retainedSandboxStateError(state: string | undefined): Error {
  const readableState = readableSandboxState(state);
  const article = /^[aeiou]/i.test(readableState) ? "an" : "a";
  if (state && !TERMINAL_SANDBOX_STATES.has(state)) {
    return new Error(`The thread's computer is in ${article} ${readableState} state that this version can't use yet. Try again in a minute.`);
  }
  return new Error(`The thread's computer is in ${article} ${readableState} state and can't be resumed. Start a new thread to continue.`);
}

function retainedSandboxSettleTimeoutError(state: string): Error {
  return new Error(`The thread's computer is still ${readableSandboxState(state)} after ${RETAINED_SANDBOX_SETTLE_TIMEOUT_MS / 1000} seconds. Try again in a minute.`);
}

async function sleepUntilAbort(
  sleep: (ms: number) => Promise<void>,
  ms: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  signal?.throwIfAborted();
  if (!signal) {
    await sleep(ms);
    return;
  }
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      if (error === undefined) resolve();
      else reject(error);
    };
    const onAbort = () => finish();
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) {
      finish();
      return;
    }
    sleep(ms).then(() => finish(), finish);
  });
}

/**
 * Re-attach to a thread's retained sandbox: resolve the binding that created it
 * (a user's computer or the deployment's provider), wake it if it was stopped,
 * and refuse one whose credential generation is obsolete. Throws when the
 * sandbox cannot be reused; incompatibility preserves it for migration. Shared by every
 * engine so the reuse rules exist once.
 */
export async function reviveRetainedSandbox(
  ctx: EngineRunContext,
  sandboxId: string,
  options: {
    readonly chip: string;
    readonly onResume?: () => void;
    readonly onStarted?: (sandbox: SandboxHandle, binding: SandboxBinding) => void;
  },
  dependencies: {
    readonly threadBinding: typeof resolveSandboxBindingForThread;
    readonly sandboxBinding: typeof resolveSandboxBindingForSandbox;
    readonly credentialsCurrent: typeof providerGatewaySandboxIsCurrent;
    readonly now?: () => number;
    readonly sleep?: (ms: number) => Promise<void>;
    readonly setTimer?: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
    readonly clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
  } = {
    threadBinding: resolveSandboxBindingForThread,
    sandboxBinding: resolveSandboxBindingForSandbox,
    credentialsCurrent: providerGatewaySandboxIsCurrent,
  },
): Promise<{ sandbox: SandboxHandle; binding: SandboxBinding }> {
  const now = dependencies.now ?? Date.now;
  const sleep = dependencies.sleep ?? ((ms: number) => Bun.sleep(ms));
  const setTimer = dependencies.setTimer ?? ((callback: () => void, ms: number) => setTimeout(callback, ms));
  const clearTimer = dependencies.clearTimer ?? ((timer: ReturnType<typeof setTimeout>) => clearTimeout(timer));
  const expected = ctx.expectedSandbox;
  if (expected && (!ctx.orgId || !ctx.threadId || expected.sandboxId !== sandboxId)) {
    throw new ExpectedSandboxMismatchError();
  }
  const cached = ctx.threadId ? getLiveThreadSandbox(ctx.threadId) : null;
  const binding = ctx.threadId && ctx.orgId
    ? await dependencies.threadBinding(ctx.orgId, ctx.threadId, expected ? { expectedSandbox: expected } : undefined)
    : await dependencies.sandboxBinding(sandboxId);
  if (expected) assertExpectedSandboxBinding(expected, binding, ctx.orgId!, sandboxId);
  let sandbox: SandboxHandle;
  if (!expected && cached?.id === sandboxId) {
    sandbox = cached;
  } else {
    ctx.signal?.throwIfAborted();
    sandbox = await binding.provider.get(sandboxId);
    ctx.signal?.throwIfAborted();
  }
  let state = sandbox.state;
  if (state && TRANSITIONAL_SANDBOX_STATES.has(state)) {
    const deadline = now() + RETAINED_SANDBOX_SETTLE_TIMEOUT_MS;
    ctx.signal?.throwIfAborted();
    await ctx.emit({ kind: "task", label: "Waiting for this task's computer to be ready…", chip: options.chip });
    while (state && TRANSITIONAL_SANDBOX_STATES.has(state)) {
      const remaining = deadline - now();
      if (remaining <= 0) {
        throw retainedSandboxSettleTimeoutError(state);
      }
      ctx.signal?.throwIfAborted();
      await sleepUntilAbort(sleep, Math.min(RETAINED_SANDBOX_POLL_INTERVAL_MS, remaining), ctx.signal);
      ctx.signal?.throwIfAborted();
      const readRemaining = deadline - now();
      if (readRemaining <= 0) throw retainedSandboxSettleTimeoutError(state);
      const readController = new AbortController();
      const abortRead = () => readController.abort(ctx.signal?.reason);
      ctx.signal?.addEventListener("abort", abortRead, { once: true });
      const readTimer = setTimer(() => readController.abort(RETAINED_SANDBOX_READ_DEADLINE), readRemaining);
      try {
        sandbox = await awaitWithSignal(() => binding.provider.get(sandboxId), readController.signal);
      } catch (error) {
        if (error === RETAINED_SANDBOX_READ_DEADLINE) throw retainedSandboxSettleTimeoutError(state);
        throw error;
      } finally {
        clearTimer(readTimer);
        ctx.signal?.removeEventListener("abort", abortRead);
      }
      state = sandbox.state;
    }
  }
  ctx.signal?.throwIfAborted();
  if (expected && sandbox.id !== expected.sandboxId) throw new ExpectedSandboxMismatchError();
  if (state === "stopped" || state === "paused" || state === "archived") {
    await ctx.emit({ kind: "task", label: "Waking up this task's computer…", chip: options.chip });
    ctx.signal?.throwIfAborted();
    await sandbox.start();
    options.onResume?.();
  } else if (state !== "started") {
    throw retainedSandboxStateError(state);
  } else {
    options.onStarted?.(sandbox, binding);
  }
  if (!(await dependencies.credentialsCurrent(sandbox))) {
    throw new RetainedSandboxRuntimeMismatchError("credential-isolation");
  }
  return { sandbox, binding };
}

export class RetainedSandboxRuntimeMismatchError extends Error {
  constructor(reason: "runtime" | "credential-isolation" | "resource" = "runtime") {
    super(`The retained workspace requires a compatible ${reason} upgrade. Its files were preserved; a safe migration is required before this thread can resume.`);
    this.name = "RetainedSandboxRuntimeMismatchError";
  }
}

export async function resolveRetainedSandbox(
  ctx: EngineRunContext,
  options: ThreadSandboxOptions,
  dependencies = {
    getSandboxId: getThreadSandbox,
    revive: reviveRetainedSandbox,
    forget: forgetLiveThreadSandbox,
  },
): Promise<{ sandbox: SandboxHandle; binding: SandboxBinding } | null> {
  if (ctx.expectedSandbox && !ctx.threadId) throw new ExpectedSandboxMismatchError();
  if (!ctx.threadId) return null;
  const sandboxId = await dependencies.getSandboxId(ctx.threadId);
  if (ctx.expectedSandbox && sandboxId !== ctx.expectedSandbox.sandboxId) throw new ExpectedSandboxMismatchError();
  if (!sandboxId) return null;
  try {
    const { sandbox, binding } = await dependencies.revive(ctx, sandboxId, {
      chip: options.chip,
      onStarted: options.onRetainedStarted,
    });
    if (!sandboxHasRequiredLabels(sandbox, options.requiredLabels)) {
      throw new RetainedSandboxRuntimeMismatchError();
    }
    if (options.minimumResources && !sandboxMeetsResourceTarget(sandbox, options.minimumResources)) {
      throw new RetainedSandboxRuntimeMismatchError("resource");
    }
    return { sandbox, binding };
  } catch (error) {
    if (error instanceof RetainedSandboxRuntimeMismatchError) throw error;
    if (error instanceof SandboxNotFoundError) {
      if (ctx.expectedSandbox) throw new ExpectedSandboxMismatchError();
      dependencies.forget(ctx.threadId, sandboxId);
      return null;
    }
    throw error;
  }
}

export async function acquireThreadSandbox(
  ctx: EngineRunContext,
  options: ThreadSandboxOptions,
  dependencies: {
    readonly retained: typeof resolveRetainedSandbox;
    readonly bindingForThread: typeof resolveSandboxBindingForThread;
    readonly bindingForRun: typeof resolveSandboxBindingForRun;
    readonly persist: typeof setRunSandbox;
    readonly repoSnapshotStore?: RepoSnapshotStore;
  } = {
    retained: resolveRetainedSandbox,
    bindingForThread: resolveSandboxBindingForThread,
    bindingForRun: resolveSandboxBindingForRun,
    persist: setRunSandbox,
  },
): Promise<ThreadSandboxLease> {
  const resourceTarget = resolveSandboxResourceTarget();
  const endRetained = ctx.timing?.begin(RUN_TIMING_STAGES.sandboxRetained);
  let retained: { sandbox: SandboxHandle; binding: SandboxBinding } | null;
  try {
    retained = await dependencies.retained(ctx, { ...options, minimumResources: resourceTarget });
  } catch (error) {
    endRetained?.(RUN_TIMING_OUTCOMES.failure);
    throw error;
  }
  endRetained?.(retained ? RUN_TIMING_OUTCOMES.hit : RUN_TIMING_OUTCOMES.miss);
  // What gets recorded next to the sandbox id: the binding that actually
  // produced it, the retained sandbox's own, else a fresh one where the thread
  // asked to run. The fresh one is resolved only when nothing is retained, so a
  // collaborator's reply reuses the thread's sandbox wherever it lives instead of
  // being asked for a machine of their own.
  const binding = retained?.binding ?? (ctx.expectedSandbox
    ? await dependencies.bindingForThread(ctx.orgId ?? "", ctx.threadId ?? "", { expectedSandbox: ctx.expectedSandbox })
    : await dependencies.bindingForRun(ctx));
  let sandbox: SandboxHandle | null = retained?.sandbox ?? null;
  let reused = sandbox !== null;
  let repoSnapshot: ThreadSandboxLease["repoSnapshot"];

  if (!sandbox) {
    await ctx.emit({ kind: "task", label: "Starting a computer for this task…", chip: options.chip });
    if (binding.kind === "cube" && binding.credential === "env" && options.warmPool !== false) {
      const endWarmPool = ctx.timing?.begin(RUN_TIMING_STAGES.sandboxWarmPool);
      try {
        sandbox = await claimCubeWarmSandbox(options.warmPool || undefined);
        endWarmPool?.(sandbox ? RUN_TIMING_OUTCOMES.hit : RUN_TIMING_OUTCOMES.miss);
        if (sandbox) await noteLostWorkspace(ctx);
      } catch (error) {
        endWarmPool?.(RUN_TIMING_OUTCOMES.failure);
        throw error;
      }
      reused = sandbox !== null;
    }
    if (!sandbox) {
      const createOpts = {
        labels: {
          ...providerGatewaySandboxLabels(ctx.runId),
          ...options.labels,
        },
        autoStopInterval: Number(process.env.SANDBOX_AUTO_STOP_MIN ?? 30),
        autoDeleteInterval: Number(process.env.SANDBOX_AUTO_DELETE_MIN ?? 4320),
      };
      const baseSnapshot = snapshotForBinding(binding, options.snapshot);
      // Try restoring a cached repository snapshot when the provider supports snapshots.
      // Pull-request checkouts require a fresh root-owned checkout, not an agent-owned snapshot.
      if (
        ctx.orgId &&
        ctx.repos?.length === 1 &&
        !hasSelectedPullRequestResource(ctx) &&
        providerSupportsSnapshots(binding.provider)
      ) {
        const { repo, branch } = parseRepoRef(ctx.repos[0]!);
        const store = dependencies.repoSnapshotStore ?? dbRepoSnapshotStore();
        const lookup = await lookupRepoSnapshot({
          orgId: ctx.orgId,
          repo,
          branch,
          providerKind: binding.kind,
          store,
          provider: binding.provider,
        }).catch(() => ({ status: "miss" as const }));
        if (lookup.status === "hit") {
          const endCreate = ctx.timing?.begin(RUN_TIMING_STAGES.sandboxCreate);
          try {
            const restored = await provisionWithRepoSnapshotFallback({
              provider: binding.provider,
              snapshotRecord: lookup.record,
              createOptions: {
                ...createOpts,
                ...(baseSnapshot ? { snapshot: baseSnapshot } : {}),
              },
              store,
              validateSandbox: (candidate) => assertSandboxResources(candidate, resourceTarget),
            });
            sandbox = restored.sandbox;
            repoSnapshot = {
              record: restored.snapshotRecord,
              restorationFailure: restored.restorationFailure,
            };
            endCreate?.(RUN_TIMING_OUTCOMES.success);
          } catch (error) {
            endCreate?.(RUN_TIMING_OUTCOMES.failure);
            throw error;
          }
        }
      }
    }
    if (!sandbox) {
      const endCreate = ctx.timing?.begin(RUN_TIMING_STAGES.sandboxCreate);
      try {
        sandbox = (await provisionSandbox({
          ctx,
          binding,
          snapshot: snapshotForBinding(binding, options.snapshot),
          chip: options.chip,
          create: {
            labels: {
              ...providerGatewaySandboxLabels(ctx.runId),
              ...options.labels,
            },
            autoStopInterval: Number(process.env.SANDBOX_AUTO_STOP_MIN ?? 30),
            autoDeleteInterval: Number(process.env.SANDBOX_AUTO_DELETE_MIN ?? 4320),
          },
          resourceTarget,
        })).sandbox;
        endCreate?.(RUN_TIMING_OUTCOMES.success);
      } catch (error) {
        endCreate?.(RUN_TIMING_OUTCOMES.failure);
        throw error;
      }
    }
  }

  try {
    assertSandboxResources(sandbox, resourceTarget);
  } catch (error) {
    // A fresh box below the target is never retained; it would only fail again.
    if (!reused) await sandbox.delete().catch(() => {});
    throw error;
  }
  await persistSandboxBeforeExecution({
    runId: ctx.runId,
    sandboxId: sandbox.id,
    reused,
    persist: (runId, sandboxId) => dependencies.persist(runId, sandboxId, bindingRecord(binding)),
    deleteFreshSandbox: () => sandbox.delete(),
  });
  if (ctx.threadId) rememberLiveThreadSandbox(ctx.threadId, sandbox);
  return {
    sandbox,
    binding,
    reused,
    retained: Boolean(ctx.threadId),
    releaseAfterRun: !ctx.threadId,
    ...(repoSnapshot ? { repoSnapshot } : {}),
  };
}
