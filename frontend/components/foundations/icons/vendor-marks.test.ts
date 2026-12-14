import { expect, test } from "bun:test";
import { RiCpuLine } from "@remixicon/react";
import { engineMarkFor } from "./vendor-marks";

// Thread tabs show the mark of whatever engine a run names, including one from a newer backend.
test("an engine id this page does not know gets the neutral mark, inherited object names included", () => {
  for (const id of ["engine-from-a-newer-backend", "__proto__", "constructor", "toString"]) {
    expect(engineMarkFor(id)).toBe(RiCpuLine);
  }
  expect(engineMarkFor("codex")).not.toBe(RiCpuLine);
});
