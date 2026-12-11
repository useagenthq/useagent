import { describe, expect, test } from "bun:test";
import {
  providerSupportsSnapshots,
  resolveCreateSnapshot,
  type SandboxProvider,
} from "../src/index";

function baseProvider(over: Partial<SandboxProvider> = {}): SandboxProvider {
  return {
    create: async () => {
      throw new Error("not implemented");
    },
    get: async () => {
      throw new Error("not implemented");
    },
    async *list() {},
    ...over,
  };
}

describe("sandbox-contract snapshot helpers", () => {
  test("providerSupportsSnapshots requires both capability flag and createSnapshot method", () => {
    expect(providerSupportsSnapshots(baseProvider())).toBe(false);
    expect(providerSupportsSnapshots(baseProvider({ capabilities: { snapshots: true } }))).toBe(false);
    expect(
      providerSupportsSnapshots(
        baseProvider({
          capabilities: { snapshots: false },
          createSnapshot: async (_id, name) => ({ id: name, name, state: "active" }),
        }),
      ),
    ).toBe(false);
    expect(
      providerSupportsSnapshots(
        baseProvider({
          capabilities: { snapshots: true },
          createSnapshot: async (_id, name) => ({ id: name, name, state: "active" }),
        }),
      ),
    ).toBe(true);
  });

  test("resolveCreateSnapshot prefers snapshotId over snapshot and trims whitespace", () => {
    expect(resolveCreateSnapshot(undefined)).toBeUndefined();
    expect(resolveCreateSnapshot({})).toBeUndefined();
    expect(resolveCreateSnapshot({ snapshot: "  base-tpl  " })).toBe("base-tpl");
    expect(resolveCreateSnapshot({ snapshot: "base-tpl", snapshotId: " snap-123 " })).toBe("snap-123");
    expect(resolveCreateSnapshot({ snapshot: "base-tpl", snapshotId: "   " })).toBe("base-tpl");
  });
});
