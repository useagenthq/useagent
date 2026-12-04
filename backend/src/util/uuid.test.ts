import { describe, expect, test } from "bun:test";
import { isUuid } from "./uuid";

describe("isUuid", () => {
  test.each([
    "550e8400-e29b-41d4-a716-446655440000",
    "550E8400-E29B-41D4-A716-446655440000",
    "019fcfd6-1806-7de1-8564-de69fd55bffb",
    "6ba7b810-9dad-11d1-80b4-00c04fd430c8",
    "00000000-0000-0000-0000-000000000000",
    // The shared policy accepts any version and variant digit.
    "550e8400-e29b-01d4-0716-446655440000",
    "550e8400-e29b-91d4-f716-446655440000",
  ])("accepts %s", (value) => {
    expect(isUuid(value)).toBe(true);
  });

  test.each([
    "",
    "550e8400e29b41d4a716446655440000",
    "{550e8400-e29b-41d4-a716-446655440000}",
    "urn:uuid:550e8400-e29b-41d4-a716-446655440000",
    " 550e8400-e29b-41d4-a716-446655440000 ",
    "550e8400-e29b-41d4-a716-446655440000\n",
    "550e8400-e29b-41d4-a716-446655440000\r",
    "550e8400-e29b-41d4-a716-44665544000",
    "550e8400-e29b-41d4-a716-44665544000g",
    "550e8400-e29b-41d4-a716-446655440000-extra",
    "prefix-550e8400-e29b-41d4-a716-446655440000-suffix",
    42,
    null,
    undefined,
    {},
  ])("rejects %p", (value) => {
    expect(isUuid(value)).toBe(false);
  });
});
