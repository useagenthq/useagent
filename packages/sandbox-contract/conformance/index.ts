import { expect, test } from "bun:test";
import {
  providerSupportsSnapshots,
  type SandboxCreateOptions,
  type SandboxProvider,
} from "../src/index";

export interface SandboxProviderConformanceFixture {
  provider: SandboxProvider;
  createOptions: SandboxCreateOptions;
  createdId: string;
  existingId: string;
  listedIds: readonly string[];
  snapshotName?: string;
}

export function sandboxProviderConformance(
  providerName: string,
  fixture: () => SandboxProviderConformanceFixture,
): void {
  test(`${providerName} normalizes create, get, and list behind the provider contract`, async () => {
    const { provider, createOptions, createdId, existingId, listedIds } = fixture();

    const created = await provider.create(createOptions);
    const existing = await provider.get(existingId);
    const listed = [];
    for await (const sandbox of provider.list()) listed.push(sandbox.id);

    expect(created.id).toBe(createdId);
    expect(existing.id).toBe(existingId);
    expect(listed).toEqual([...listedIds]);
  });

  test(`${providerName} declares snapshot capability consistently`, async () => {
    const { provider, createdId, snapshotName } = fixture();
    if (!providerSupportsSnapshots(provider)) {
      expect(Boolean(provider.capabilities?.snapshots)).toBe(false);
      return;
    }
    expect(typeof provider.createSnapshot).toBe("function");
    expect(typeof provider.deleteSnapshot).toBe("function");
    if (snapshotName) {
      const info = await provider.createSnapshot!(createdId, snapshotName);
      expect(info.id.length).toBeGreaterThan(0);
      expect(info.name).toBe(snapshotName);
      await provider.deleteSnapshot!(info.id);
    }
  });
}
