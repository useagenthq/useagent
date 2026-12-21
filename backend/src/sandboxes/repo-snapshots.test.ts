import { describe, expect, spyOn, test } from "bun:test";
import type {
  SandboxCreateOptions,
  SandboxHandle,
  SandboxProvider,
} from "@useagent/sandbox-contract";
import {
  buildRepoSnapshotName,
  cleanupExpiredRepoSnapshots,
  computeRepoSnapshotFingerprint,
  lookupRepoSnapshot,
  memoryRepoSnapshotStore,
  provisionWithRepoSnapshotFallback,
  runRepoSetupWithSnapshot,
  sanitizeNonSecretConfig,
} from "./repo-snapshots";

function fakeSandbox(options: {
  id?: string;
  onExec?: (command: string, cwd?: string) => { exitCode: number; result: string };
} = {}): SandboxHandle {
  return {
    id: options.id ?? "sbx-1",
    cpu: 4,
    memory: 8,
    state: "started",
    process: {
      executeCommand: async (command, cwd) =>
        options.onExec?.(command, cwd) ?? { exitCode: 0, result: "" },
      createSession: async () => {},
      deleteSession: async () => {},
      getSession: async () => ({ commands: [] }),
      executeSessionCommand: async () => ({ cmdId: "cmd-1", exitCode: 0 }),
      getSessionCommandLogs: async () => ({ output: "", stdout: "", stderr: "" }),
      createPty: async () => {
        throw new Error("not implemented");
      },
    },
    fs: {
      getFileDetails: async () => ({ size: 0 }),
      downloadFile: async () => Buffer.alloc(0),
      uploadFile: async () => {},
    },
    start: async () => {},
    delete: async () => {},
    getPreviewLink: async () => ({ url: "https://example.test" }),
  };
}

function fakeSnapshotProvider(options: {
  supportsSnapshots?: boolean;
  onCreate?: (opts?: SandboxCreateOptions) => SandboxHandle;
  onCreateSnapshot?: (sourceId: string, name: string) => { id: string; name: string; state: "active" | "error" };
  onDeleteSnapshot?: (id: string) => void;
} = {}): SandboxProvider & {
  createdFromSnapshots: Array<string | undefined>;
  savedSnapshots: Array<{ sourceId: string; name: string }>;
  deletedSnapshots: string[];
} {
  const createdFromSnapshots: Array<string | undefined> = [];
  const savedSnapshots: Array<{ sourceId: string; name: string }> = [];
  const deletedSnapshots: string[] = [];
  const supports = options.supportsSnapshots ?? true;
  return {
    createdFromSnapshots,
    savedSnapshots,
    deletedSnapshots,
    capabilities: { snapshots: supports },
    create: async (opts) => {
      createdFromSnapshots.push(opts?.snapshotId ?? opts?.snapshot);
      return options.onCreate?.(opts) ?? fakeSandbox({ id: `sbx-created-${createdFromSnapshots.length}` });
    },
    get: async (id) => fakeSandbox({ id }),
    async *list() {},
    ...(supports
      ? {
          createSnapshot: async (sourceId: string, name: string) => {
            savedSnapshots.push({ sourceId, name });
            return options.onCreateSnapshot?.(sourceId, name) ?? {
              id: `snap:${name}`,
              name,
              state: "active" as const,
            };
          },
          deleteSnapshot: async (id: string) => {
            deletedSnapshots.push(id);
            options.onDeleteSnapshot?.(id);
          },
        }
      : {}),
  };
}

describe("repository sandbox snapshot lifecycle", () => {
  test("1. first run runs setup and creates a reusable snapshot", async () => {
    const store = memoryRepoSnapshotStore();
    const provider = fakeSnapshotProvider();
    const executed: string[] = [];
    let clock = 1_700_000_000_000;
    const now = () => {
      clock += 250;
      return new Date(clock);
    };
    const sandbox = fakeSandbox({
      id: "sbx-first",
      onExec: (cmd) => {
        executed.push(cmd);
        return { exitCode: 0, result: "installed" };
      },
    });

    const result = await runRepoSetupWithSnapshot({
      orgId: "org-alpha",
      repo: "acme/web",
      branch: "main",
      repoDir: "/root/work/acme/web",
      sandbox,
      provider,
      runtimeConfig: { providerKind: "daytona", baseTemplate: "useagent-base" },
      store,
      inspected: {
        lockfileHashes: { "bun.lock": "aaa111" },
        setupScriptPath: null,
        setupScriptHash: null,
        detectedInstallCommand: "bun install --frozen-lockfile",
      },
      now,
    });

    expect(executed).toEqual(["bun install --frozen-lockfile"]);
    expect(provider.savedSnapshots).toHaveLength(1);
    expect(result.snapshotCreated).not.toBeNull();
    expect(result.setupMetadata.snapshot_used).toBe(false);
    expect(result.setupMetadata.snapshot_id).toBe(result.snapshotCreated!.providerSnapshotId);
    expect(result.setupMetadata.setup_duration_ms).toBeGreaterThan(0);
    expect(store.records.size).toBe(1);
  });

  test("repository setup runs as the non-root agent user", async () => {
    const commands: string[] = [];
    const provider = fakeSnapshotProvider();
    const result = await runRepoSetupWithSnapshot({
      orgId: "org-alpha",
      repo: "acme/web",
      branch: "main",
      repoDir: "/root/work/acme/web",
      sandbox: fakeSandbox({
        onExec: (command) => {
          commands.push(command);
          return { exitCode: 0, result: "" };
        },
      }),
      provider,
      runtimeConfig: { providerKind: "daytona" },
      store: memoryRepoSnapshotStore(),
      inspected: {
        lockfileHashes: { "bun.lock": "aaa111" },
        setupScriptPath: null,
        setupScriptHash: null,
        detectedInstallCommand: "bun install --frozen-lockfile",
      },
      setupUser: {
        uid: 1000,
        gid: 1000,
        home: "/home/user",
        ownershipMarker: "/root/.useagent/repo-runtime-ownership/repo",
        rootAccessCommand: "setfacl -m 'u:1000:x' /root",
      },
    });

    expect(commands[0]).toContain("chown -R 1000:1000 -- '/root/work/acme/web'");
    expect(commands[1]).toContain("setfacl -m 'u:1000:x' /root");
    const setup = commands.find((command) => command.includes("setpriv"));
    expect(setup).toContain("setpriv --reuid=1000 --regid=1000 --clear-groups --no-new-privs");
    expect(setup).toContain("env HOME='/home/user' USER=user LOGNAME=user sh -c");
    expect(setup).toContain("'bun install --frozen-lockfile'");
    expect(result.snapshotCreated).not.toBeNull();
  });

  test("2. second run reuses compatible snapshot and skips redundant dependency install", async () => {
    const store = memoryRepoSnapshotStore();
    const provider = fakeSnapshotProvider();
    const now = () => new Date("2026-10-01T12:00:00Z");
    const inspected = {
      lockfileHashes: { "bun.lock": "aaa111" },
      setupScriptPath: null,
      setupScriptHash: null,
      detectedInstallCommand: "bun install --frozen-lockfile",
    };

    const first = await runRepoSetupWithSnapshot({
      orgId: "org-alpha",
      repo: "acme/web",
      branch: "main",
      repoDir: "/root/work/acme/web",
      sandbox: fakeSandbox({ id: "sbx-1" }),
      provider,
      runtimeConfig: { providerKind: "daytona", baseTemplate: "useagent-base" },
      store,
      inspected,
      now,
    });
    expect(first.snapshotCreated).not.toBeNull();

    // Lookup finds the active snapshot
    const lookup = await lookupRepoSnapshot({
      orgId: "org-alpha",
      repo: "acme/web",
      branch: "main",
      providerKind: "daytona",
      store,
      provider,
      now,
    });
    expect(lookup.status).toBe("hit");
    if (lookup.status !== "hit") throw new Error("expected hit");

    // Restore from snapshot
    const restored = await provisionWithRepoSnapshotFallback({
      provider,
      snapshotRecord: lookup.record,
      createOptions: { snapshot: "useagent-base" },
      store,
      now,
    });
    expect(restored.snapshotUsed).toBe(true);
    expect(provider.createdFromSnapshots).toEqual([first.snapshotCreated!.providerSnapshotId]);

    // Second run with matching lockfile skips setup command completely
    const secondExecuted: string[] = [];
    const second = await runRepoSetupWithSnapshot({
      orgId: "org-alpha",
      repo: "acme/web",
      branch: "main",
      repoDir: "/root/work/acme/web",
      sandbox: fakeSandbox({
        id: restored.sandbox.id,
        onExec: (cmd) => {
          secondExecuted.push(cmd);
          return { exitCode: 0, result: "" };
        },
      }),
      provider,
      runtimeConfig: { providerKind: "daytona", baseTemplate: "useagent-base" },
      store,
      restoredSnapshot: restored.snapshotRecord,
      inspected,
      now,
    });

    expect(secondExecuted).toEqual([]);
    expect(second.setupMetadata.snapshot_used).toBe(true);
    expect(second.setupMetadata.snapshot_id).toBe(first.snapshotCreated!.providerSnapshotId);
    expect(second.snapshotCreated).toBeNull();
  });

  test("3. lockfile change invalidates snapshot and triggers fresh setup", async () => {
    const store = memoryRepoSnapshotStore();
    const provider = fakeSnapshotProvider();
    const now = () => new Date("2026-10-01T12:00:00Z");

    const first = await runRepoSetupWithSnapshot({
      orgId: "org-alpha",
      repo: "acme/web",
      branch: "main",
      repoDir: "/root/work/acme/web",
      sandbox: fakeSandbox({ id: "sbx-1" }),
      provider,
      runtimeConfig: { providerKind: "daytona" },
      store,
      inspected: {
        lockfileHashes: { "bun.lock": "hash-v1" },
        setupScriptPath: null,
        setupScriptHash: null,
        detectedInstallCommand: "bun install --frozen-lockfile",
      },
      now,
    });

    const executed: string[] = [];
    const second = await runRepoSetupWithSnapshot({
      orgId: "org-alpha",
      repo: "acme/web",
      branch: "main",
      repoDir: "/root/work/acme/web",
      sandbox: fakeSandbox({
        id: "sbx-2",
        onExec: (cmd) => {
          executed.push(cmd);
          return { exitCode: 0, result: "" };
        },
      }),
      provider,
      runtimeConfig: { providerKind: "daytona" },
      store,
      restoredSnapshot: first.snapshotCreated,
      inspected: {
        lockfileHashes: { "bun.lock": "hash-v2-changed" },
        setupScriptPath: null,
        setupScriptHash: null,
        detectedInstallCommand: "bun install --frozen-lockfile",
      },
      now,
    });

    expect(executed).toEqual(["bun install --frozen-lockfile"]);
    expect(second.setupMetadata.snapshot_used).toBe(false);
    expect(second.setupMetadata.invalidation_reason).toBe("lockfile_or_setup_changed");
    expect(provider.deletedSnapshots).toEqual([first.snapshotCreated!.providerSnapshotId]);
    expect(store.records.get(first.snapshotCreated!.id)?.status).toBe("invalidated");
    expect(second.snapshotCreated).not.toBeNull();
    expect(second.snapshotCreated!.fingerprint).not.toBe(first.snapshotCreated!.fingerprint);
  });

  test("4. setup script change invalidates snapshot", async () => {
    const store = memoryRepoSnapshotStore();
    const provider = fakeSnapshotProvider();
    const now = () => new Date("2026-10-01T12:00:00Z");

    const first = await runRepoSetupWithSnapshot({
      orgId: "org-alpha",
      repo: "acme/web",
      branch: "main",
      repoDir: "/root/work/acme/web",
      sandbox: fakeSandbox({ id: "sbx-1" }),
      provider,
      runtimeConfig: { providerKind: "cube" },
      store,
      inspected: {
        lockfileHashes: { "bun.lock": "same-lock" },
        setupScriptPath: ".useagent/setup.sh",
        setupScriptHash: "script-v1",
        detectedInstallCommand: "sh '.useagent/setup.sh'",
      },
      now,
    });

    const second = await runRepoSetupWithSnapshot({
      orgId: "org-alpha",
      repo: "acme/web",
      branch: "main",
      repoDir: "/root/work/acme/web",
      sandbox: fakeSandbox({ id: "sbx-2" }),
      provider,
      runtimeConfig: { providerKind: "cube" },
      store,
      restoredSnapshot: first.snapshotCreated,
      inspected: {
        lockfileHashes: { "bun.lock": "same-lock" },
        setupScriptPath: ".useagent/setup.sh",
        setupScriptHash: "script-v2",
        detectedInstallCommand: "sh '.useagent/setup.sh'",
      },
      now,
    });

    expect(second.setupMetadata.snapshot_used).toBe(false);
    expect(second.setupMetadata.invalidation_reason).toBe("lockfile_or_setup_changed");
    expect(store.records.get(first.snapshotCreated!.id)?.status).toBe("invalidated");
    expect(provider.deletedSnapshots).toContain(first.snapshotCreated!.providerSnapshotId);
  });

  test("5. failed setup never creates a reusable snapshot", async () => {
    const store = memoryRepoSnapshotStore();
    const provider = fakeSnapshotProvider();

    await expect(
      runRepoSetupWithSnapshot({
        orgId: "org-alpha",
        repo: "acme/web",
        branch: "main",
        repoDir: "/root/work/acme/web",
        sandbox: fakeSandbox({
          id: "sbx-fail",
          onExec: () => ({ exitCode: 1, result: "ERR! package not found" }),
        }),
        provider,
        runtimeConfig: { providerKind: "daytona" },
        store,
        inspected: {
          lockfileHashes: { "package-lock.json": "npm-1" },
          setupScriptPath: null,
          setupScriptHash: null,
          detectedInstallCommand: "npm ci",
        },
      }),
    ).rejects.toThrow("repository setup failed (exit 1)");

    expect(provider.savedSnapshots).toEqual([]);
    expect(store.records.size).toBe(0);
  });

  test("snapshot-store read errors are cache misses and do not block repository setup", async () => {
    const baseStore = memoryRepoSnapshotStore();
    const store = {
      ...baseStore,
      async findActive() {
        throw new Error("org-alpha acme/web secret-canary");
      },
    };
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const executed: string[] = [];

    const result = await runRepoSetupWithSnapshot({
      orgId: "org-alpha",
      repo: "acme/web",
      branch: "main",
      repoDir: "/root/work/acme/web",
      sandbox: fakeSandbox({
        onExec: (command) => {
          executed.push(command);
          return { exitCode: 0, result: "installed" };
        },
      }),
      provider: fakeSnapshotProvider(),
      runtimeConfig: { providerKind: "daytona" },
      store,
      inspected: {
        lockfileHashes: { "bun.lock": "aaa111" },
        setupScriptPath: null,
        setupScriptHash: null,
        detectedInstallCommand: "bun install --frozen-lockfile",
      },
    });

    expect(executed).toEqual(["bun install --frozen-lockfile"]);
    expect(result.setupMetadata.snapshot_used).toBe(false);
    expect(warn).toHaveBeenCalledWith(
      "[repo-snapshot] lookup failed; treating as cache miss",
    );
    warn.mockRestore();
  });

  test("cache upkeep errors on expiry and fingerprint invalidation do not abort setup", async () => {
    const baseStore = memoryRepoSnapshotStore();
    const t0 = new Date("2026-10-01T00:00:00Z");
    const tExpired = new Date("2026-10-10T00:00:00Z");
    await baseStore.insert({
      id: "snap-exp-err",
      orgId: "org-alpha",
      repo: "acme/web",
      branch: "main",
      providerKind: "daytona",
      fingerprint: "fp-old",
      providerSnapshotId: "prov-snap-exp-err",
      setupDurationMs: 500,
      createdAt: t0,
      expiresAt: new Date(t0.getTime() + 1_000),
    });

    const failingUpkeepStore = {
      ...baseStore,
      async markExpired() {
        throw new Error("secret db error during markExpired");
      },
      async invalidate() {
        throw new Error("secret db error during invalidate");
      },
    };
    const warn = spyOn(console, "warn").mockImplementation(() => {});

    const expiredLookup = await lookupRepoSnapshot({
      orgId: "org-alpha",
      repo: "acme/web",
      branch: "main",
      providerKind: "daytona",
      store: failingUpkeepStore,
      provider: fakeSnapshotProvider(),
      now: () => tExpired,
    });
    expect(expiredLookup.status).toBe("expired");
    expect(warn).toHaveBeenCalledWith("[repo-snapshot] failed to mark expired snapshot");

    const executed: string[] = [];
    const setupResult = await runRepoSetupWithSnapshot({
      orgId: "org-alpha",
      repo: "acme/web",
      branch: "main",
      repoDir: "/root/work/acme/web",
      sandbox: fakeSandbox({
        onExec: (command) => {
          executed.push(command);
          return { exitCode: 0, result: "installed" };
        },
      }),
      provider: fakeSnapshotProvider(),
      runtimeConfig: { providerKind: "daytona" },
      store: failingUpkeepStore,
      inspected: {
        lockfileHashes: { "bun.lock": "new-hash" },
        setupScriptPath: null,
        setupScriptHash: null,
        detectedInstallCommand: "bun install --frozen-lockfile",
      },
      now: () => new Date(t0.getTime() + 500),
    });
    expect(executed).toEqual(["bun install --frozen-lockfile"]);
    expect(setupResult.setupMetadata.invalidation_reason).toBe("lockfile_or_setup_changed");
    expect(warn).toHaveBeenCalledWith("[repo-snapshot] failed to invalidate stale snapshot");
    warn.mockRestore();
  });

  test("markUsed failure keeps the restored snapshot sandbox instead of recreating", async () => {
    const baseStore = memoryRepoSnapshotStore();
    const now = () => new Date("2026-10-01T12:00:00Z");
    const record = await baseStore.insert({
      id: "snap-mark-used-fail",
      orgId: "org-alpha",
      repo: "acme/web",
      branch: "main",
      providerKind: "daytona",
      fingerprint: "fp-1",
      providerSnapshotId: "prov-snap-ok",
      setupDurationMs: 1000,
      createdAt: now(),
      expiresAt: new Date(now().getTime() + 60_000),
    });
    const store = {
      ...baseStore,
      async markUsed() {
        throw new Error("markUsed transient failure");
      },
    };
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const provider = fakeSnapshotProvider();

    const restored = await provisionWithRepoSnapshotFallback({
      provider,
      snapshotRecord: record,
      createOptions: { snapshot: "useagent-base" },
      store,
      now,
    });
    expect(restored.snapshotUsed).toBe(true);
    expect(restored.snapshotRecord).toBe(record);
    expect(provider.createdFromSnapshots).toEqual(["prov-snap-ok"]);
    expect(store.records.get("snap-mark-used-fail")?.status).toBe("active");
    expect(warn).toHaveBeenCalledWith("[repo-snapshot] failed to record snapshot usage");
    warn.mockRestore();
  });

  test("6. expired snapshots are rejected on lookup and cleaned up by expiration helper", async () => {
    const store = memoryRepoSnapshotStore();
    const provider = fakeSnapshotProvider();
    const t0 = new Date("2026-10-01T00:00:00Z");
    const tExpired = new Date("2026-10-10T00:00:00Z");

    const first = await runRepoSetupWithSnapshot({
      orgId: "org-alpha",
      repo: "acme/web",
      branch: "main",
      repoDir: "/root/work/acme/web",
      sandbox: fakeSandbox({ id: "sbx-1" }),
      provider,
      runtimeConfig: { providerKind: "daytona" },
      store,
      inspected: {
        lockfileHashes: { "bun.lock": "abc" },
        setupScriptPath: null,
        setupScriptHash: null,
        detectedInstallCommand: "bun install --frozen-lockfile",
      },
      ttlMs: 1_000,
      now: () => t0,
    });

    const lookup = await lookupRepoSnapshot({
      orgId: "org-alpha",
      repo: "acme/web",
      branch: "main",
      providerKind: "daytona",
      store,
      provider,
      now: () => tExpired,
    });
    expect(lookup.status).toBe("expired");
    expect(store.records.get(first.snapshotCreated!.id)?.status).toBe("expired");
    expect(provider.deletedSnapshots).toEqual([first.snapshotCreated!.providerSnapshotId]);

    // Also test batch cleanup helper on another expired snapshot
    await store.insert({
      id: "snap-exp-2",
      orgId: "org-alpha",
      repo: "acme/api",
      branch: "main",
      providerKind: "daytona",
      fingerprint: "fp-2",
      providerSnapshotId: "prov-snap-2",
      setupDurationMs: 500,
      createdAt: t0,
      expiresAt: new Date(t0.getTime() + 500),
    });
    const cleaned = await cleanupExpiredRepoSnapshots({
      store,
      providerForKind: () => provider,
      now: () => tExpired,
    });
    expect(cleaned).toEqual({ cleaned: 1, failed: 0 });
    expect(store.records.get("snap-exp-2")?.status).toBe("expired");
    expect(provider.deletedSnapshots).toContain("prov-snap-2");
  });

  test("7. cross-workspace / cross-org reuse is impossible", async () => {
    const store = memoryRepoSnapshotStore();
    const provider = fakeSnapshotProvider();
    const now = () => new Date("2026-10-01T12:00:00Z");

    await runRepoSetupWithSnapshot({
      orgId: "org-alpha",
      repo: "acme/shared-repo",
      branch: "main",
      repoDir: "/root/work/acme/shared-repo",
      sandbox: fakeSandbox({ id: "sbx-alpha" }),
      provider,
      runtimeConfig: { providerKind: "daytona" },
      store,
      inspected: {
        lockfileHashes: { "bun.lock": "same-lock" },
        setupScriptPath: null,
        setupScriptHash: null,
        detectedInstallCommand: "bun install --frozen-lockfile",
      },
      now,
    });

    // Org Beta looking up the exact same repo & branch MUST get a miss
    const betaLookup = await lookupRepoSnapshot({
      orgId: "org-beta",
      repo: "acme/shared-repo",
      branch: "main",
      providerKind: "daytona",
      store,
      provider,
      now,
    });
    expect(betaLookup.status).toBe("miss");

    // Fingerprints also differ by orgId
    const fpAlpha = computeRepoSnapshotFingerprint({
      orgId: "org-alpha",
      repo: "acme/shared-repo",
      branch: "main",
      lockfileHashes: { "bun.lock": "same-lock" },
      runtimeConfig: { providerKind: "daytona" },
    });
    const fpBeta = computeRepoSnapshotFingerprint({
      orgId: "org-beta",
      repo: "acme/shared-repo",
      branch: "main",
      lockfileHashes: { "bun.lock": "same-lock" },
      runtimeConfig: { providerKind: "daytona" },
    });
    expect(fpAlpha.fingerprint).not.toBe(fpBeta.fingerprint);
  });

  test("8. snapshot restoration failure falls back cleanly to fresh provisioning and records failure metadata", async () => {
    const store = memoryRepoSnapshotStore();
    const now = () => new Date("2026-10-01T12:00:00Z");
    const brokenRecord = await store.insert({
      id: "snap-broken",
      orgId: "org-alpha",
      repo: "acme/web",
      branch: "main",
      providerKind: "daytona",
      fingerprint: "fp-1",
      providerSnapshotId: "snap-corrupt-1",
      setupDurationMs: 1200,
      createdAt: now(),
      expiresAt: new Date(now().getTime() + 60_000),
    });

    const provider = fakeSnapshotProvider({
      onCreate: (opts) => {
        if (opts?.snapshotId === "snap-corrupt-1") {
          throw new Error("provider snapshot corrupt or evicted");
        }
        return fakeSandbox({ id: "sbx-fresh-fallback" });
      },
    });

    const restored = await provisionWithRepoSnapshotFallback({
      provider,
      snapshotRecord: brokenRecord,
      createOptions: { snapshot: "useagent-base" },
      store,
      now,
    });

    expect(restored.snapshotUsed).toBe(false);
    expect(restored.snapshotRecord).toBeNull();
    expect(restored.sandbox.id).toBe("sbx-fresh-fallback");
    expect(restored.restorationFailure).toContain("provider snapshot corrupt or evicted");
    expect(provider.createdFromSnapshots).toEqual(["snap-corrupt-1", "useagent-base"]);
    expect(store.records.get("snap-broken")?.status).toBe("invalidated");
    expect(store.records.get("snap-broken")?.invalidationReason).toBe("restoration_failed");
  });

  test("secrets are stripped from fingerprints and never appear in snapshot names", () => {
    const safe = sanitizeNonSecretConfig({
      NODE_ENV: "production",
      BUN_VERSION: "1.3.14",
      GITHUB_TOKEN: "ghp_super_secret",
      API_KEY: "sk-secret",
      DB_PASSWORD: "hunter2",
      MY_AUTH_HEADER: "Bearer xyz",
    });
    expect(safe).toEqual({
      BUN_VERSION: "1.3.14",
      NODE_ENV: "production",
    });

    const fp1 = computeRepoSnapshotFingerprint({
      orgId: "org-1",
      repo: "acme/app",
      branch: "main",
      lockfileHashes: { "bun.lock": "abc" },
      runtimeConfig: {
        providerKind: "daytona",
        configFlags: { NODE_ENV: "test", SECRET_TOKEN: "val-1" },
      },
    });
    const fp2 = computeRepoSnapshotFingerprint({
      orgId: "org-1",
      repo: "acme/app",
      branch: "main",
      lockfileHashes: { "bun.lock": "abc" },
      runtimeConfig: {
        providerKind: "daytona",
        configFlags: { NODE_ENV: "test", SECRET_TOKEN: "val-2-different" },
      },
    });
    expect(fp1.fingerprint).toBe(fp2.fingerprint);

    const name = buildRepoSnapshotName("org-secret-id", "acme/private-repo", "main", fp1.fingerprint);
    expect(name).not.toContain("org-secret-id");
    expect(name).not.toContain("private-repo");
    expect(name).toMatch(/^ua-repo-[a-f0-9]{10}-[a-f0-9]{12}$/);
  });

  test("provider without snapshot capability degrades gracefully", async () => {
    const store = memoryRepoSnapshotStore();
    const provider = fakeSnapshotProvider({ supportsSnapshots: false });

    const result = await runRepoSetupWithSnapshot({
      orgId: "org-alpha",
      repo: "acme/web",
      branch: "main",
      repoDir: "/root/work/acme/web",
      sandbox: fakeSandbox({ id: "sbx-local" }),
      provider,
      runtimeConfig: { providerKind: "local" },
      store,
      inspected: {
        lockfileHashes: { "bun.lock": "abc" },
        setupScriptPath: null,
        setupScriptHash: null,
        detectedInstallCommand: "bun install --frozen-lockfile",
      },
    });

    expect(result.snapshotCreated).toBeNull();
    expect(result.setupMetadata.snapshot_used).toBe(false);
    expect(store.records.size).toBe(0);
  });
});
