import { describe, expect, test } from "bun:test";
import { isPgInteger } from "./pg-integer";

describe("isPgInteger", () => {
  test.each([0, -1, 2_147_483_647, -2_147_483_648])("accepts %p", (value) => {
    expect(isPgInteger(value)).toBe(true);
  });

  test.each([
    1.5,
    2_147_483_648,
    -2_147_483_649,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    "1",
    null,
  ])("rejects %p", (value) => {
    expect(isPgInteger(value)).toBe(false);
  });
});
