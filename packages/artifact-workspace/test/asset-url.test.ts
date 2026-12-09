import { describe, expect, test } from "bun:test";
import { isSafeArtifactAssetUrl } from "../src/asset-url";

describe("isSafeArtifactAssetUrl", () => {
  test("accepts ordinary spaces in HTTPS and same-origin image URLs", () => {
    expect(isSafeArtifactAssetUrl("https://cdn.example/team photo.png")).toBe(true);
    expect(isSafeArtifactAssetUrl("/assets/team photo.png")).toBe(true);
    expect(isSafeArtifactAssetUrl("/ /host/image.png")).toBe(true);
    expect(isSafeArtifactAssetUrl("/assets/team.png ")).toBe(true);
    expect(isSafeArtifactAssetUrl("https://cdn.example/team.png ")).toBe(true);
  });

  test("rejects a leading-space protocol-relative URL", () => {
    expect(isSafeArtifactAssetUrl(" //evil.example/x.png")).toBe(false);
  });
});
