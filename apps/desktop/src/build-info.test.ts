import { expect, test } from "bun:test";
import { BUILD_STAMP, buildStamp } from "./build-info";

test("uses the development build stamp when no build define is present", () => {
  expect(BUILD_STAMP).toBe("dev");
  expect(buildStamp(undefined)).toBe("dev");
  expect(buildStamp(42)).toBe("dev");
  expect(buildStamp("")).toBe("dev");
  expect(buildStamp("cb60f2cf")).toBe("cb60f2cf");
});
