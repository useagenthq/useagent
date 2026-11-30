import { describe, expect, test } from "bun:test";
import { runAttachmentIds } from "./run-create-policy";

describe("runAttachmentIds", () => {
  test("accepts v7 and uppercase v4 upload ids", () => {
    const ids = [
      "019fcfd6-1806-7de1-8564-de69fd55bffb",
      "550E8400-E29B-41D4-A716-446655440000",
    ];

    expect(runAttachmentIds(ids, true)).toEqual({ ok: true, ids });
  });

  test("preserves the invalid upload id response", () => {
    expect(runAttachmentIds(["not-a-uuid"], true)).toEqual({
      ok: false,
      error: "attachments contain an invalid upload id",
      status: 400,
    });
  });
});
