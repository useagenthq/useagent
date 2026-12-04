import { describe, expect, test } from "bun:test";
import {
  idempotencyKeyRefusal,
  isReservedIdempotencyKey,
} from "./handoff-keys";

describe("idempotencyKeyRefusal", () => {
  test("describes a required key without a length limit", () => {
    expect(idempotencyKeyRefusal("idempotency_key_required")).toEqual({
      error: "idempotency_key_required",
      message: "Send an Idempotency-Key header with a unique value for this request, such as a UUID, and reuse it only to retry the same request.",
    });
  });

  test("describes a required key with a length limit", () => {
    expect(idempotencyKeyRefusal("idempotency_key_required", { maxLength: 512 })).toEqual({
      error: "idempotency_key_required",
      message: "Send an Idempotency-Key header with a unique value for this request, such as a UUID, and reuse it only to retry the same request. It can be up to 512 characters.",
    });
  });

  test("describes an invalid thread key", () => {
    expect(idempotencyKeyRefusal("invalid_idempotency_key", { maxLength: 240 })).toEqual({
      error: "invalid_idempotency_key",
      message: "Send an Idempotency-Key header of 1 to 240 characters.",
    });
  });

  test("describes an invalid fleet batch key", () => {
    expect(idempotencyKeyRefusal("idempotency_key_invalid", { maxLength: 512 })).toEqual({
      error: "idempotency_key_invalid",
      message: "Send an Idempotency-Key header of 1 to 512 characters.",
    });
  });

  test("describes reserved prefixes", () => {
    const refusal = idempotencyKeyRefusal("reserved_idempotency_key");
    expect(refusal).toEqual({
      error: "reserved_idempotency_key",
      message: "Idempotency keys that start with bot-handoff:, bot-handoff-followup: or cancel: are reserved. Use a different key.",
    });
  });

  test("describes an optional key with a reserved prefix", () => {
    expect(idempotencyKeyRefusal("reserved_idempotency_key", { optional: true })).toEqual({
      error: "reserved_idempotency_key",
      message: "Idempotency keys that start with bot-handoff:, bot-handoff-followup: or cancel: are reserved. Use a different key. You can also leave the Idempotency-Key header out.",
    });
  });
});

describe("isReservedIdempotencyKey", () => {
  test("recognizes every reserved prefix", () => {
    expect(isReservedIdempotencyKey("bot-handoff:r:b")).toBe(true);
    expect(isReservedIdempotencyKey("bot-handoff-followup:t:b:k")).toBe(true);
    expect(isReservedIdempotencyKey("cancel:x")).toBe(true);
  });

  test("does not reserve similar values without a listed prefix", () => {
    expect(isReservedIdempotencyKey("bot-handoffx")).toBe(false);
    expect(isReservedIdempotencyKey("cancel")).toBe(false);
    expect(isReservedIdempotencyKey("7d6ce7dd-50da-4641-8f5e-55446d489cc4")).toBe(false);
  });
});
