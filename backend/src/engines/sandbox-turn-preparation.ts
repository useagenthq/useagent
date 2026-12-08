import { providerSupportsSnapshots } from "@useagent/sandbox-contract";
import { sandboxRuntimeLayout, type SandboxHandle } from "../sandboxes/provider";
import { SANDBOX_STATE_DIR } from "../sandboxes/sandbox-names";
import type { SandboxBinding } from "../sandboxes/binding";
import {
  dbRepoSnapshotStore,
  runRepoSetupWithSnapshot,
  type RepoSnapshotStore,
} from "../sandboxes/repo-snapshots";
import { parseRepoRef } from "../github/repo-ref";
import { setRunSetupMetadata } from "../runs/repo";
import { acquireThreadSandbox } from "./thread-sandbox";
import {
  checkoutPullRequestResources,
  prepareRepos,
  runtimeUserOwnershipMarker,
  shq,
} from "./repo-prep";
import type { EngineRunContext } from "./types";
import { materializeRunInputs } from "../uploads/materialize";
import {
  composeSecretEnv,
  materializeSecretInjection,
  PROVIDER_SECRET_NAMES,
  recordSecretsInjected,
} from "../secrets/inject";
import { createSecretRedactor } from "../secrets/redact";
import { buildRuntimeIdentityPreflightCommand, resolveRuntimeWorkspaceRoot } from "./runtime-environment";
import { dropPrefetchedSandboxResults, prefetchSandboxCommand } from "../sandboxes/command-prefetch";
import { buildRootTraversalAccessCommand } from "./runtime-user-permissions";

export interface SandboxTurnPreparationOptions<T> {
  readonly snapshot: string;
  readonly chip: string;
  readonly warmPool?: string;
  readonly labels?: Record<string, string>;
  readonly requiredLabels?: Record<string, string>;
  readonly timingPrefix: string;
  /** Providers that establish a lower-privilege runtime user must run after
   * repository/input materialization so ownership cannot race those writes. */
  readonly providerAfterResources?: boolean;
  /** Provider-specific retained-sandbox fencing that must complete before any
   * repository or input mutation begins. */
  readonly prepareSandbox?: (
    sandbox: SandboxHandle,
    binding: SandboxBinding,
  ) => Promise<void>;
  /** One-time provider installation for a fresh sandbox. This phase may write
   * stable runtime settings, but must not mint a run-bound capability or lease. */
  readonly prepareStableProvider?: (
    sandbox: SandboxHandle,
    workdir: string,
    binding: SandboxBinding,
  ) => Promise<void>;
  readonly resourceUser?: {
    readonly uid: number;
    readonly gid: number;
    readonly home: string;
  } | ((binding: SandboxBinding) => {
    readonly uid: number;
    readonly gid: number;
    readonly home: string;
  } | undefined);
  readonly prepareProvider: (
    sandbox: SandboxHandle,
    workdir: string,
    binding: SandboxBinding,
    preparation: { readonly stableProviderPrepared: boolean },
  ) => Promise<T>;
  readonly closeProvider?: (state: T) => Promise<void>;
  /** A retained sandbox is up: issue the provider's read-only warm-turn checks
   * now, for its preparation steps to take instead of running them in turn. */
  readonly prefetchProvider?: (sandbox: SandboxHandle) => void;
}

export interface PreparedSandboxTurn<T> {
  readonly sandbox: SandboxHandle;
  readonly workdir: string;
  readonly providerState: T;
  readonly redact: ReturnType<typeof createSecretRedactor>;
  close(): Promise<void>;
}

/** Shared sandbox preparation for native resident harnesses. Provider setup is
 * the only variable step; repo, upload, secret, timing, and cleanup semantics
 * stay identical across adapters. */
export async function prepareSandboxTurn<T>(
  ctx: EngineRunContext,
  options: SandboxTurnPreparationOptions<T>,
  dependencies: {
    readonly acquireThreadSandbox: typeof acquireThreadSandbox;
    readonly repoSnapshotStore?: RepoSnapshotStore;
    readonly persistSetupMetadata?: typeof setRunSetupMetadata;
    readonly materializeInputs?: typeof materializeRunInputs;
  } = { acquireThreadSandbox },
): Promise<PreparedSandboxTurn<T>> {
  const secretInjection = await composeSecretEnv(ctx, { excludeNames: PROVIDER_SECRET_NAMES });
  const redact = createSecretRedactor(secretInjection.redactionValues);
  const endSandbox = ctx.timing?.begin(`${options.timingPrefix}.sandbox_acquire`);
  // A retained sandbox's warm checks start while acquisition checks its
  // credentials; whatever this turn does not take is dropped when it ends.
  let warmed: SandboxHandle | null = null;
  const lease = await dependencies.acquireThreadSandbox(ctx, {
    snapshot: options.snapshot,
    chip: options.chip,
    warmPool: options.warmPool,
    labels: options.labels,
    requiredLabels: options.requiredLabels,
    onRetainedStarted(sandbox, binding) {
      warmed = sandbox;
      dropPrefetchedSandboxResults(sandbox);
      // A fenced provider keeps every sandbox write, even this mkdir, after its fence.
      if (!options.prepareSandbox) {
        prefetchSandboxCommand(sandbox, buildRuntimeIdentityPreflightCommand(sandboxRuntimeLayout(binding.kind)), 10);
      }
      options.prefetchProvider?.(sandbox);
    },
  }).catch((error: unknown) => {
    if (warmed) dropPrefetchedSandboxResults(warmed);
    throw error;
  });
  endSandbox?.();

  const endPrepare = ctx.timing?.begin(`${options.timingPrefix}.prepare`);
  let providerState: T | undefined;
  let providerPrepared = false;
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    try {
      if (providerPrepared && options.closeProvider) {
        await options.closeProvider(providerState as T);
      }
    } finally {
      if (lease.releaseAfterRun) await lease.sandbox.delete().catch(() => {});
    }
  };
  try {
    const { sandbox } = lease;
    const stage = async <V>(name: string, operation: () => Promise<V>): Promise<V> => {
      const end = ctx.timing?.begin(`${options.timingPrefix}.prepare.${name}`);
      try {
        return await operation();
      } finally {
        end?.();
      }
    };
    if (options.prepareSandbox) {
      await stage("sandbox_fence", () => options.prepareSandbox!(sandbox, lease.binding));
    }
    const runtimeLayout = sandboxRuntimeLayout(lease.binding.kind);
    const workdir = await stage("workspace_root", () =>
      resolveRuntimeWorkspaceRoot(sandbox, runtimeLayout)
    );
    const resourceUser = typeof options.resourceUser === "function"
      ? options.resourceUser(lease.binding)
      : options.resourceUser;
    if (resourceUser) {
      const rootAccess = buildRootTraversalAccessCommand({
        paths: ["/root"],
        uid: resourceUser.uid,
        gid: resourceUser.gid,
      });
      const owned = await stage("workspace_owner", () => sandbox.process.executeCommand(
        `set -eu\n${rootAccess}\n` +
          `test -d ${shq(workdir)} && test ! -L ${shq(workdir)} && ` +
          `test "$(realpath -e -- ${shq(workdir)})" = ${shq(workdir)} && ` +
          `chown root:root -- ${shq(workdir)} && chmod 1777 -- ${shq(workdir)} && ` +
          `test "$(stat -c '%u:%g:%a' -- ${shq(workdir)})" = "0:0:1777"`,
        undefined,
        undefined,
        10,
      ));
      if ((owned.exitCode ?? 1) !== 0) {
        throw new Error("failed to prepare lower-privilege workspace owner");
      }
    }
    await stage("secrets", () =>
      materializeSecretInjection(
        (command) => sandbox.process.executeCommand(command, undefined, undefined, 30),
        secretInjection,
      ),
    );
    const prepareStableProvider = options.prepareStableProvider;
    let stableProviderPrepared = false;
    if (!lease.reused && prepareStableProvider) {
      await stage("provider_bootstrap", () =>
        prepareStableProvider(sandbox, workdir, lease.binding)
      );
      stableProviderPrepared = true;
      ctx.signal.throwIfAborted();
    }
    const prepareResources = async () => {
      const snapshotRestore = Boolean(lease.repoSnapshot?.record);
      const mayCaptureRepoSnapshot =
        !lease.reused &&
        Boolean(ctx.orgId) &&
        ctx.repos?.length === 1 &&
        providerSupportsSnapshots(lease.binding.provider);
      const prepareReposAndSnapshots = () => stage("repos", async () => {
        const changed = await prepareRepos(sandbox, workdir, ctx, runtimeLayout, {
          refreshSnapshot: snapshotRestore,
        });
        const pullRequests = await checkoutPullRequestResources(
          sandbox,
          workdir,
          ctx.resolvedResources ?? [],
          ctx,
          runtimeLayout,
        );
        if (
          !lease.reused &&
          ctx.orgId &&
          ctx.repos?.length === 1 &&
          (providerSupportsSnapshots(lease.binding.provider) ||
            dependencies.repoSnapshotStore !== undefined)
        ) {
          const { repo, branch } = parseRepoRef(ctx.repos[0]!);
          const repoDir = `${workdir}/${repo}`;
          const store = dependencies.repoSnapshotStore ?? dbRepoSnapshotStore();
          const persistMeta = dependencies.persistSetupMetadata ?? setRunSetupMetadata;
          const setupResult = await runRepoSetupWithSnapshot({
            orgId: ctx.orgId,
            repo,
            branch,
            repoDir,
            sandbox,
            provider: lease.binding.provider,
            runtimeConfig: {
              providerKind: lease.binding.kind,
              baseTemplate: options.snapshot || null,
            },
            store,
            restoredSnapshot: lease.repoSnapshot?.record ?? null,
            restorationFailure: lease.repoSnapshot?.restorationFailure ?? null,
            ...(runtimeLayout.runsAsRoot
              ? {
                  setupUser: {
                    uid: 1000,
                    gid: 1000,
                    home: "/home/user",
                    ownershipMarker: runtimeUserOwnershipMarker(repoDir, runtimeLayout),
                    rootAccessCommand: buildRootTraversalAccessCommand({
                      paths: ["/root"],
                      uid: 1000,
                      gid: 1000,
                    }),
                  },
                }
              : {}),
            onStep: async (label) => {
              await ctx.emit({ kind: "command", label, chip: "setup" });
            },
          });
          await persistMeta(ctx.runId, setupResult.setupMetadata).catch(() => {});
        }
        return [...new Set([...changed, ...pullRequests])];
      });
      const prepareInputs = () => stage("inputs", () =>
        (dependencies.materializeInputs ?? materializeRunInputs)(sandbox, ctx, resourceUser)
      );
      let changedRepoPaths: readonly string[];
      if (mayCaptureRepoSnapshot) {
        changedRepoPaths = await prepareReposAndSnapshots();
        await prepareInputs();
      } else {
        [changedRepoPaths] = await Promise.all([
          prepareReposAndSnapshots(),
          prepareInputs(),
        ]);
      }
      if (resourceUser && changedRepoPaths.length > 0) {
        const markers = changedRepoPaths.map((path) => {
          const marker = shq(runtimeUserOwnershipMarker(path, runtimeLayout));
          return `printf 'uid=%s gid=%s\n' ${resourceUser.uid} ${resourceUser.gid} > ${marker} && chmod 600 ${marker}`;
        });
        const transferred = await stage("repo_owner", () => sandbox.process.executeCommand(
          `install -d -m 700 /root/${SANDBOX_STATE_DIR}/repo-runtime-ownership && ` +
            `find ${changedRepoPaths.map(shq).join(" ")} -xdev -depth -exec chown -h ${resourceUser.uid}:${resourceUser.gid} -- {} + && ` +
            markers.join(" && "),
          undefined,
          undefined,
          30,
        ));
        if ((transferred.exitCode ?? 1) !== 0) {
          throw new Error("failed to transfer prepared repositories to runtime user");
        }
      }
    };
    const prepareProvider = () => stage("provider_bridge", async () => {
      const state = await options.prepareProvider(sandbox, workdir, lease.binding, {
        stableProviderPrepared,
      });
      providerState = state;
      providerPrepared = true;
      return state;
    });
    const recordOutputBaseline = async () => {
      if (ctx.prepareOutputCapture) {
        await stage("output_baseline", () => ctx.prepareOutputCapture!(sandbox, workdir));
      }
    };
    let resolvedProviderState: T;
    let outputBaselineRecorded = false;
    if (
      options.providerAfterResources ||
      (!lease.reused && options.prepareStableProvider)
    ) {
      await prepareResources();
      ctx.signal.throwIfAborted();
      resolvedProviderState = await prepareProvider();
    } else {
      // A provider that overlaps resources writes nothing under the workspace,
      // so the output baseline follows the resources, not the provider.
      const providerOperation = prepareProvider();
      const resourcesOperation = prepareResources().then(recordOutputBaseline);
      try {
        [resolvedProviderState] = await Promise.all([providerOperation, resourcesOperation]);
      } catch (error) {
        await Promise.allSettled([providerOperation, resourcesOperation]);
        throw error;
      }
      outputBaselineRecorded = true;
    }
    await stage("secrets_marker", () => recordSecretsInjected(ctx, secretInjection));
    // Resources-first providers may re-own the workspace (a recursive chown
    // touches every file), so their baseline is taken after them.
    if (!outputBaselineRecorded) await recordOutputBaseline();
    return {
      sandbox,
      workdir,
      providerState: resolvedProviderState,
      redact,
      close,
    };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  } finally {
    dropPrefetchedSandboxResults(lease.sandbox);
    endPrepare?.();
  }
}
