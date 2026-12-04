import { describe, expect, test } from "bun:test";
import { bootIndicatorLabel } from "./orb-boot-indicator";

describe("bootIndicatorLabel", () => {
  test("describes a starting Daytona computer in plain words", () => {
    expect(bootIndicatorLabel("daytona", "running")).toBe("Starting the computer");
  });

  test("keeps the queued and engine startup labels", () => {
    expect(bootIndicatorLabel("daytona", "queued")).toBe("Queued");
    expect(bootIndicatorLabel("codex", "running")).toBe("Booting Codex");
  });
});
