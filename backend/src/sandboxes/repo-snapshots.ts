import { createHash, randomUUID } from "node:crypto";
import { and, desc, eq, lte } from "drizzle-orm";
import {
  providerSupportsSnapshots,
  type SandboxCreateOptions,
  type SandboxHandle,
  type SandboxProvider,
  type SandboxProviderKind,
} from "@useagent/sandbox-contract";
import type { RunSetupMetadata } from "@useagent/agent-client/wire";
import { db } from "../db/client";
import { sandboxSnapshots, type SandboxSnapshotStatus } from "../db/schema";
import { errorMessage } from "../util/error-message";
import { shellQuote as shq } from "../util/shell-quote";

/** Lockfiles inspected when computing a repository's dependency fingerprint. */
export const REPO_LOCKFILES = [
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "Cargo.lock",
  "poetry.lock",
  "uv.lock",
  "go.sum",
  "Gemfile.lock",
  "composer.lock",
  "flake.lock",
  "Pipfile.lock",
  "requirements.txt",
] as const;

export const REPO_SETUP_SCRIPT_PATHS = [
  ".useagent/setup.sh",
  "scripts/setup.sh",
] as const;

/** Default snapshot TTL: 7 days. */
export const DEFAULT_SNAPSHOT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const SECRET_KEY_PATTERN =
  /(?:secret|token|key|password|passwd|pwd|credential|auth|private|cookie|bearer|cert|sig)/i;

export interface RepoSnapshotRuntimeConfig {
  readonly providerKind: SandboxProviderKind;
  readonly baseTemplate?: string | null;
  readonly runtimeVersion?: string | null;
  /** Non-secret configuration keys or flags (values are never hashed if key looks sensitive). */
  readonly configFlags?: Readonly<Record<string, string | number | boolean | null | undefined>>;
}

export interface RepoSnapshotFingerprintInput {
  readonly orgId: string;
  readonly repo: string;
  readonly branch?: string | null;
  /** Map of relative lockfile path -> SHA-256 hex hash of its contents. */
  readonly lockfileHashes: Readonly<Record<string, string>>;
  /** SHA-256 hex hash (or raw text, which will be hashed) of the setup script / command. */
  readonly setupScriptHash?: string | null;
  readonly setupCommand?: string | null;
  readonly runtimeConfig: RepoSnapshotRuntimeConfig;
}

export interface RepoSnapshotFingerprintParts {
  readonly fingerprint: string;
  readonly lockfilesDigest: string;
  readonly setupDigest: string;
  readonly runtimeDigest: string;
}

export interface RepoSnapshotRecord {
  readonly id: string;
  readonly orgId: string;
  readonly repo: string;
  readonly branch: string;
  readonly providerKind: SandboxProviderKind;
  readonly fingerprint: string;
  readonly providerSnapshotId: string;
  readonly setupDurationMs: number;
  readonly status: SandboxSnapshotStatus;
  readonly invalidationReason: string | null;
  readonly createdAt: Date;
  readonly expiresAt: Date;
  readonly invalidatedAt: Date | null;
  readonly lastUsedAt: Date | null;
}

export interface NewRepoSnapshotRecord {
  readonly id: string;
  readonly orgId: string;
  readonly repo: string;
  readonly branch: string;
  readonly providerKind: SandboxProviderKind;
  readonly fingerprint: string;
  readonly providerSnapshotId: string;
  readonly setupDurationMs: number;
  readonly createdAt: Date;
  readonly expiresAt: Date;
}

export interface RepoSnapshotStore {
  findActive(query: {
    readonly orgId: string;
    readonly repo: string;
    readonly branch: string;
    readonly providerKind: SandboxProviderKind;
  }): Promise<RepoSnapshotRecord | null>;
  insert(record: NewRepoSnapshotRecord): Promise<RepoSnapshotRecord>;
  markUsed(id: string, usedAt: Date): Promise<void>;
  invalidate(id: string, reason: string, invalidatedAt: Date): Promise<void>;
  markExpired(id: string, expiredAt: Date): Promise<void>;
  listExpiredActive(now: Date, limit?: number): Promise<RepoSnapshotRecord[]>;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function normalizeRepoKey(repo: string): string {
  return repo.trim().toLowerCase();
}

export function normalizeBranchKey(branch?: string | null): string {
  const trimmed = branch?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : "default";
}

/** Strip any key that looks like a secret or credential so secrets never enter a fingerprint. */
export function sanitizeNonSecretConfig(
  flags?: Readonly<Record<string, string | number | boolean | null | undefined>>,
): Record<string, string> {
  if (!flags) return {};
  const entries: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(flags)) {
    if (value === undefined || value === null) continue;
    if (SECRET_KEY_PATTERN.test(key)) continue;
    entries.push([key, String(value)]);
  }
  entries.sort(([a], [b]) => a.localeCompare(b));
  return Object.fromEntries(entries);
}

/**
 * Compute a deterministic SHA-256 fingerprint for a repository's prepared
 * environment. Strictly scoped by `orgId` so cross-org reuse is impossible.
 */
export function computeRepoSnapshotFingerprint(
  input: RepoSnapshotFingerprintInput,
): RepoSnapshotFingerprintParts {
  const orgId = input.orgId.trim();
  if (!orgId) {
    throw new Error("orgId is required to compute a repository snapshot fingerprint");
  }
  const repo = normalizeRepoKey(input.repo);
  const branch = normalizeBranchKey(input.branch);

  const sortedLockfiles = Object.entries(input.lockfileHashes)
    .filter(([, hash]) => Boolean(hash))
    .sort(([a], [b]) => a.localeCompare(b));
  const lockfilesDigest = sha256(JSON.stringify(sortedLockfiles));

  const setupPayload = {
    scriptHash: input.setupScriptHash ?? null,
    command: input.setupCommand?.trim() || null,
  };
  const setupDigest = sha256(JSON.stringify(setupPayload));

  const safeFlags = sanitizeNonSecretConfig(input.runtimeConfig.configFlags);
  const runtimeDigest = sha256(
    JSON.stringify({
      providerKind: input.runtimeConfig.providerKind,
      baseTemplate: input.runtimeConfig.baseTemplate?.trim() || null,
      runtimeVersion: input.runtimeConfig.runtimeVersion?.trim() || null,
      configFlags: safeFlags,
    }),
  );

  const fingerprint = sha256(
    JSON.stringify({
      v: 1,
      orgId,
      repo,
      branch,
      lockfilesDigest,
      setupDigest,
      runtimeDigest,
    }),
  );

  return { fingerprint, lockfilesDigest, setupDigest, runtimeDigest };
}

/** Build a provider-safe snapshot name containing no secrets or raw org identifiers. */
export function buildRepoSnapshotName(
  orgId: string,
  repo: string,
  branch: string,
  fingerprint: string,
): string {
  const scopeHash = sha256(`${orgId}:${normalizeRepoKey(repo)}:${normalizeBranchKey(branch)}`).slice(0, 10);
  return `ua-repo-${scopeHash}-${fingerprint.slice(0, 12)}`;
}

/** Default Drizzle/Postgres snapshot store. */
export function dbRepoSnapshotStore(): RepoSnapshotStore {
  return {
    async findActive({ orgId, repo, branch, providerKind }) {
      const [row] = await db
        .select()
        .from(sandboxSnapshots)
        .where(
          and(
            eq(sandboxSnapshots.orgId, orgId),
            eq(sandboxSnapshots.repo, normalizeRepoKey(repo)),
            eq(sandboxSnapshots.branch, normalizeBranchKey(branch)),
            eq(sandboxSnapshots.providerKind, providerKind),
            eq(sandboxSnapshots.status, "active"),
          ),
        )
        .orderBy(desc(sandboxSnapshots.createdAt))
        .limit(1);
      return row ?? null;
    },
    async insert(record) {
      const [inserted] = await db
        .insert(sandboxSnapshots)
        .values({
          id: record.id,
          orgId: record.orgId,
          repo: normalizeRepoKey(record.repo),
          branch: normalizeBranchKey(record.branch),
          providerKind: record.providerKind,
          fingerprint: record.fingerprint,
          providerSnapshotId: record.providerSnapshotId,
          setupDurationMs: Math.max(0, Math.round(record.setupDurationMs)),
          status: "active",
          createdAt: record.createdAt,
          expiresAt: record.expiresAt,
        })
        .returning();
      return inserted!;
    },
    async markUsed(id, usedAt) {
      await db
        .update(sandboxSnapshots)
        .set({ lastUsedAt: usedAt })
        .where(eq(sandboxSnapshots.id, id));
    },
    async invalidate(id, reason, invalidatedAt) {
      await db
        .update(sandboxSnapshots)
        .set({
          status: "invalidated",
          invalidationReason: reason,
          invalidatedAt,
        })
        .where(eq(sandboxSnapshots.id, id));
    },
    async markExpired(id, expiredAt) {
      await db
        .update(sandboxSnapshots)
        .set({
          status: "expired",
          invalidationReason: "snapshot_expired",
          invalidatedAt: expiredAt,
        })
        .where(eq(sandboxSnapshots.id, id));
    },
    async listExpiredActive(now, limit = 50) {
      return await db
        .select()
        .from(sandboxSnapshots)
        .where(
          and(
            eq(sandboxSnapshots.status, "active"),
            lte(sandboxSnapshots.expiresAt, now),
          ),
        )
        .limit(limit);
    },
  };
}

/** In-memory snapshot store for hermetic tests. */
export function memoryRepoSnapshotStore(): RepoSnapshotStore & {
  readonly records: Map<string, RepoSnapshotRecord>;
} {
  const records = new Map<string, RepoSnapshotRecord>();
  return {
    records,
    async findActive({ orgId, repo, branch, providerKind }) {
      const normRepo = normalizeRepoKey(repo);
      const normBranch = normalizeBranchKey(branch);
      const matches = [...records.values()]
        .filter(
          (r) =>
            r.orgId === orgId &&
            r.repo === normRepo &&
            r.branch === normBranch &&
            r.providerKind === providerKind &&
            r.status === "active",
        )
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
      return matches[0] ?? null;
    },
    async insert(record) {
      const stored: RepoSnapshotRecord = {
        ...record,
        repo: normalizeRepoKey(record.repo),
        branch: normalizeBranchKey(record.branch),
        setupDurationMs: Math.max(0, Math.round(record.setupDurationMs)),
        status: "active",
        invalidationReason: null,
        invalidatedAt: null,
        lastUsedAt: null,
      };
      records.set(stored.id, stored);
      return stored;
    },
    async markUsed(id, usedAt) {
      const existing = records.get(id);
      if (existing) records.set(id, { ...existing, lastUsedAt: usedAt });
    },
    async invalidate(id, reason, invalidatedAt) {
      const existing = records.get(id);
      if (existing) {
        records.set(id, {
          ...existing,
          status: "invalidated",
          invalidationReason: reason,
          invalidatedAt,
        });
      }
    },
    async markExpired(id, expiredAt) {
      const existing = records.get(id);
      if (existing) {
        records.set(id, {
          ...existing,
          status: "expired",
          invalidationReason: "snapshot_expired",
          invalidatedAt: expiredAt,
        });
      }
    },
    async listExpiredActive(now, limit = 50) {
      return [...records.values()]
        .filter((r) => r.status === "active" && r.expiresAt.getTime() <= now.getTime())
        .slice(0, limit);
    },
  };
}

export type RepoSnapshotLookupResult =
  | { readonly status: "hit"; readonly record: RepoSnapshotRecord }
  | { readonly status: "miss" }
  | {
      readonly status: "expired" | "invalidated";
      readonly invalidationReason: string;
      readonly staleRecord: RepoSnapshotRecord;
    };

export async function lookupRepoSnapshot(input: {
  readonly orgId: string | null | undefined;
  readonly repo: string;
  readonly branch?: string | null;
  readonly providerKind: SandboxProviderKind;
  readonly expectedFingerprint?: string;
  readonly mismatchReason?: string;
  readonly store: RepoSnapshotStore;
  readonly provider?: SandboxProvider;
  readonly now?: () => Date;
}): Promise<RepoSnapshotLookupResult> {
  const orgId = input.orgId?.trim();
  if (!orgId) return { status: "miss" };

  const now = (input.now ?? (() => new Date()))();
  let record: RepoSnapshotRecord | null;
  try {
    record = await input.store.findActive({
      orgId,
      repo: normalizeRepoKey(input.repo),
      branch: normalizeBranchKey(input.branch),
      providerKind: input.providerKind,
    });
  } catch {
    console.warn("[repo-snapshot] lookup failed; treating as cache miss");
    return { status: "miss" };
  }
  if (!record) return { status: "miss" };

  if (record.expiresAt.getTime() <= now.getTime()) {
    await input.store.markExpired(record.id, now).catch(() => {
      console.warn("[repo-snapshot] failed to mark expired snapshot");
    });
    await input.provider?.deleteSnapshot?.(record.providerSnapshotId).catch(() => {});
    return {
      status: "expired",
      invalidationReason: "snapshot_expired",
      staleRecord: record,
    };
  }

  if (input.expectedFingerprint && record.fingerprint !== input.expectedFingerprint) {
    const reason = input.mismatchReason ?? "fingerprint_changed";
    await input.store.invalidate(record.id, reason, now).catch(() => {
      console.warn("[repo-snapshot] failed to invalidate stale snapshot");
    });
    await input.provider?.deleteSnapshot?.(record.providerSnapshotId).catch(() => {});
    return {
      status: "invalidated",
      invalidationReason: reason,
      staleRecord: record,
    };
  }

  return { status: "hit", record };
}

export interface SnapshotRestorationResult {
  readonly sandbox: SandboxHandle;
  readonly snapshotUsed: boolean;
  readonly snapshotRecord: RepoSnapshotRecord | null;
  readonly restorationFailure: string | null;
}

/**
 * Attempt to provision a sandbox from a cached repository snapshot. If
 * restoration fails, invalidate the broken snapshot and fall back cleanly to
 * fresh provisioning.
 */
export async function provisionWithRepoSnapshotFallback(input: {
  readonly provider: SandboxProvider;
  readonly snapshotRecord: RepoSnapshotRecord;
  readonly createOptions: SandboxCreateOptions;
  readonly store: RepoSnapshotStore;
  readonly validateSandbox?: (sandbox: SandboxHandle) => void;
  readonly now?: () => Date;
}): Promise<SnapshotRestorationResult> {
  const now = (input.now ?? (() => new Date()))();
  let invalidationReason = "restoration_failed";
  try {
    if (input.provider.ensureTemplate) {
      const status = await input.provider.ensureTemplate(input.snapshotRecord.providerSnapshotId);
      if (status.state !== "active") {
        throw new Error(
          `snapshot ${input.snapshotRecord.providerSnapshotId} is ${status.state}${status.detail ? ` (${status.detail})` : ""}`,
        );
      }
    }
    const sandbox = await input.provider.create({
      ...input.createOptions,
      snapshotId: input.snapshotRecord.providerSnapshotId,
    });
    if (input.validateSandbox) {
      try {
        input.validateSandbox(sandbox);
      } catch (error) {
        invalidationReason = "resources_incompatible";
        await sandbox.delete().catch(() => {});
        throw error;
      }
    }
    await input.store.markUsed(input.snapshotRecord.id, now).catch(() => {
      console.warn("[repo-snapshot] failed to record snapshot usage");
    });
    return {
      sandbox,
      snapshotUsed: true,
      snapshotRecord: input.snapshotRecord,
      restorationFailure: null,
    };
  } catch (error) {
    const failure = errorMessage(error);
    await input.store.invalidate(input.snapshotRecord.id, invalidationReason, now).catch(() => {});
    await input.provider.deleteSnapshot?.(input.snapshotRecord.providerSnapshotId).catch(() => {});
    const sandbox = await input.provider.create(input.createOptions);
    return {
      sandbox,
      snapshotUsed: false,
      snapshotRecord: null,
      restorationFailure: failure,
    };
  }
}

export interface InspectedRepoSetup {
  readonly lockfileHashes: Record<string, string>;
  readonly setupScriptPath: string | null;
  readonly setupScriptHash: string | null;
  readonly detectedInstallCommand: string | null;
}

const LOCKFILE_INSTALL_COMMANDS: ReadonlyArray<readonly [string, string]> = [
  ["bun.lock", "bun install --frozen-lockfile"],
  ["bun.lockb", "bun install --frozen-lockfile"],
  ["pnpm-lock.yaml", "pnpm install --frozen-lockfile"],
  ["yarn.lock", "yarn install --frozen-lockfile"],
  ["package-lock.json", "npm ci"],
  ["Cargo.lock", "cargo fetch --locked"],
  ["uv.lock", "uv sync --frozen"],
  ["poetry.lock", "poetry install --no-interaction"],
  ["go.sum", "go mod download"],
  ["Gemfile.lock", "bundle install"],
];

export function inferRepoInstallCommand(
  lockfileHashes: Readonly<Record<string, string>>,
  setupScriptPath: string | null,
): string | null {
  if (setupScriptPath) return `sh ${shq(setupScriptPath)}`;
  for (const [file, command] of LOCKFILE_INSTALL_COMMANDS) {
    if (lockfileHashes[file]) return command;
  }
  return null;
}

/**
 * Inspect lockfiles and setup scripts in a cloned repository inside the sandbox
 * using one bounded read-only command.
 */
export async function inspectSandboxRepoSetup(
  sandbox: Pick<SandboxHandle, "process">,
  repoDir: string,
): Promise<InspectedRepoSetup> {
  const lockList = REPO_LOCKFILES.map(shq).join(" ");
  const scriptList = REPO_SETUP_SCRIPT_PATHS.map(shq).join(" ");
  const cmd =
    `cd ${shq(repoDir)} 2>/dev/null || exit 0; ` +
    `for f in ${lockList}; do ` +
    `if [ -f "$f" ]; then H="$(sha256sum "$f" 2>/dev/null | cut -d' ' -f1)"; printf 'LOCK %s %s\\n' "$f" "$H"; fi; ` +
    `done; ` +
    `for s in ${scriptList}; do ` +
    `if [ -f "$s" ]; then H="$(sha256sum "$s" 2>/dev/null | cut -d' ' -f1)"; printf 'SCRIPT %s %s\\n' "$s" "$H"; break; fi; ` +
    `done`;
  const res = await sandbox.process.executeCommand(cmd, undefined, undefined, 15);
  const lockfileHashes: Record<string, string> = {};
  let setupScriptPath: string | null = null;
  let setupScriptHash: string | null = null;
  for (const line of (res.result ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("LOCK ")) {
      const [, file, hash] = trimmed.split(" ");
      if (file && hash) lockfileHashes[file] = hash;
    } else if (trimmed.startsWith("SCRIPT ")) {
      const [, file, hash] = trimmed.split(" ");
      if (file && hash) {
        setupScriptPath = file;
        setupScriptHash = hash;
      }
    }
  }
  return {
    lockfileHashes,
    setupScriptPath,
    setupScriptHash,
    detectedInstallCommand: inferRepoInstallCommand(lockfileHashes, setupScriptPath),
  };
}

export interface RunRepoSetupWithSnapshotInput {
  readonly orgId: string;
  readonly repo: string;
  readonly branch?: string | null;
  readonly repoDir: string;
  readonly sandbox: SandboxHandle;
  readonly provider: SandboxProvider;
  readonly runtimeConfig: RepoSnapshotRuntimeConfig;
  readonly store: RepoSnapshotStore;
  /** Snapshot record that this sandbox was restored from, if any. */
  readonly restoredSnapshot?: RepoSnapshotRecord | null;
  readonly restorationFailure?: string | null;
  /** Optional explicit setup command overriding auto-detected install command. */
  readonly setupCommand?: string | null;
  readonly setupUser?: {
    readonly uid: number;
    readonly gid: number;
    readonly home: string;
    readonly ownershipMarker: string;
    readonly rootAccessCommand: string;
  };
  /** Override lockfile/script inspection (useful in tests). */
  readonly inspected?: InspectedRepoSetup;
  readonly ttlMs?: number;
  readonly now?: () => Date;
  readonly onStep?: (label: string) => Promise<void> | void;
}

export interface RunRepoSetupWithSnapshotResult {
  readonly setupMetadata: RunSetupMetadata;
  readonly snapshotCreated: RepoSnapshotRecord | null;
}

/**
 * Execute repository setup (or skip it when a valid matching snapshot was used)
 * and capture a new reusable snapshot after successful setup.
 *
 * Invariants:
 * - Never creates a snapshot if setup fails.
 * - Invalidates stale snapshots if lockfile, setup script, or runtime config changed.
 * - Strictly scoped by `orgId`.
 */
export async function runRepoSetupWithSnapshot(
  input: RunRepoSetupWithSnapshotInput,
): Promise<RunRepoSetupWithSnapshotResult> {
  const nowFn = input.now ?? (() => new Date());
  const startedAt = nowFn().getTime();
  const inspected = input.inspected ?? (await inspectSandboxRepoSetup(input.sandbox, input.repoDir));
  const setupCommand = input.setupCommand !== undefined ? input.setupCommand : inspected.detectedInstallCommand;
  const { fingerprint } = computeRepoSnapshotFingerprint({
    orgId: input.orgId,
    repo: input.repo,
    branch: input.branch,
    lockfileHashes: inspected.lockfileHashes,
    setupScriptHash: inspected.setupScriptHash,
    setupCommand,
    runtimeConfig: input.runtimeConfig,
  });

  if (input.setupUser && !input.restoredSnapshot) {
    const { uid, gid, ownershipMarker } = input.setupUser;
    const parent = ownershipMarker.slice(0, ownershipMarker.lastIndexOf("/"));
    const prepared = await input.sandbox.process.executeCommand(
      `set -eu\n` +
        `chown -R ${uid}:${gid} -- ${shq(input.repoDir)}\n` +
        `install -d -m 700 ${shq(parent)}\n` +
        `printf 'uid=%s gid=%s\\n' ${uid} ${gid} > ${shq(ownershipMarker)}\n` +
        `chmod 600 ${shq(ownershipMarker)}`,
      undefined,
      undefined,
      60,
    );
    if ((prepared.exitCode ?? 1) !== 0) {
      throw new Error("failed to prepare repository for the agent user");
    }
  }

  // Fast path: sandbox was restored from a matching snapshot -> skip setup!
  if (input.restoredSnapshot && input.restoredSnapshot.fingerprint === fingerprint) {
    const setupDurationMs = Math.max(0, nowFn().getTime() - startedAt);
    await input.store.markUsed(input.restoredSnapshot.id, nowFn()).catch(() => {});
    return {
      setupMetadata: {
        setup_duration_ms: setupDurationMs,
        snapshot_used: true,
        snapshot_id: input.restoredSnapshot.providerSnapshotId,
        snapshot_created_at: input.restoredSnapshot.createdAt.toISOString(),
        invalidation_reason: null,
        restoration_failure: input.restorationFailure ?? null,
      },
      snapshotCreated: null,
    };
  }

  // Check if there is an existing active snapshot (or restored snapshot) whose fingerprint no longer matches.
  let invalidationReason: string | null = null;
  if (input.restoredSnapshot && input.restoredSnapshot.fingerprint !== fingerprint) {
    invalidationReason = "lockfile_or_setup_changed";
    await input.store.invalidate(input.restoredSnapshot.id, invalidationReason, nowFn()).catch(() => {});
    await input.provider.deleteSnapshot?.(input.restoredSnapshot.providerSnapshotId).catch(() => {});
  } else {
    const lookup = await lookupRepoSnapshot({
      orgId: input.orgId,
      repo: input.repo,
      branch: input.branch,
      providerKind: input.runtimeConfig.providerKind,
      expectedFingerprint: fingerprint,
      mismatchReason: "lockfile_or_setup_changed",
      store: input.store,
      provider: input.provider,
      now: nowFn,
    });
    if (lookup.status === "expired" || lookup.status === "invalidated") {
      invalidationReason = lookup.invalidationReason;
    }
  }

  // Run fresh setup if there is a setup command.
  if (setupCommand) {
    await input.onStep?.(`Running repository setup (${setupCommand})`);
    let command = setupCommand;
    if (input.setupUser) {
      const { uid, gid, home, rootAccessCommand } = input.setupUser;
      const access = await input.sandbox.process.executeCommand(
        `set -eu\n${rootAccessCommand}`,
        undefined,
        undefined,
        15,
      );
      if ((access.exitCode ?? 1) !== 0) {
        throw new Error("failed to prepare repository setup access for the agent user");
      }
      command =
        `setpriv --reuid=${uid} --regid=${gid} --clear-groups --no-new-privs -- ` +
        `env HOME=${shq(home)} USER=user LOGNAME=user sh -c ${shq(setupCommand)}`;
    }
    const result = await input.sandbox.process.executeCommand(
      command,
      input.repoDir,
      undefined,
      600,
    );
    if ((result.exitCode ?? 1) !== 0) {
      // NEVER create a reusable snapshot when setup fails.
      const detail = (result.result ?? "").trim().slice(-400);
      throw new Error(
        `repository setup failed (exit ${result.exitCode ?? 1})${detail ? `: ${detail}` : ""}`,
      );
    }
  }

  const setupDurationMs = Math.max(0, nowFn().getTime() - startedAt);
  let snapshotCreated: RepoSnapshotRecord | null = null;

  // Capture a new snapshot only when the provider supports snapshots and setup succeeded.
  if (providerSupportsSnapshots(input.provider)) {
    const snapshotName = buildRepoSnapshotName(
      input.orgId,
      input.repo,
      normalizeBranchKey(input.branch),
      fingerprint,
    );
    try {
      const info = await input.provider.createSnapshot!(input.sandbox.id, snapshotName);
      if (info.state === "active") {
        const createdAt = nowFn();
        const ttlMs = input.ttlMs ?? DEFAULT_SNAPSHOT_TTL_MS;
        snapshotCreated = await input.store.insert({
          id: randomUUID(),
          orgId: input.orgId,
          repo: input.repo,
          branch: normalizeBranchKey(input.branch),
          providerKind: input.runtimeConfig.providerKind,
          fingerprint,
          providerSnapshotId: info.id,
          setupDurationMs,
          createdAt,
          expiresAt: new Date(createdAt.getTime() + ttlMs),
        });
      }
    } catch {
      // Best-effort snapshot capture: never fail a run because caching failed.
    }
  }

  return {
    setupMetadata: {
      setup_duration_ms: setupDurationMs,
      snapshot_used: false,
      snapshot_id: snapshotCreated?.providerSnapshotId ?? null,
      snapshot_created_at: snapshotCreated?.createdAt.toISOString() ?? null,
      invalidation_reason: invalidationReason,
      restoration_failure: input.restorationFailure ?? null,
    },
    snapshotCreated,
  };
}

/**
 * Mark expired active snapshots as expired and delete them from the provider
 * (best-effort). Safe to run periodically or on demand.
 */
export async function cleanupExpiredRepoSnapshots(input: {
  readonly store: RepoSnapshotStore;
  readonly providerForKind: (kind: SandboxProviderKind) => SandboxProvider | null;
  readonly now?: () => Date;
  readonly limit?: number;
}): Promise<{ readonly cleaned: number; readonly failed: number }> {
  const now = (input.now ?? (() => new Date()))();
  const expired = await input.store.listExpiredActive(now, input.limit);
  let cleaned = 0;
  let failed = 0;
  for (const record of expired) {
    try {
      await input.store.markExpired(record.id, now);
      const provider = input.providerForKind(record.providerKind);
      await provider?.deleteSnapshot?.(record.providerSnapshotId).catch(() => {});
      cleaned += 1;
    } catch {
      failed += 1;
    }
  }
  return { cleaned, failed };
}
