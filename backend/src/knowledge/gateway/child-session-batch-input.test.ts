import { describe, expect, test } from "bun:test";
import { parseChildBatchChildren } from "./child-session-tools";

describe("child session batch input", () => {
  test.each([[5], [null], [[]]] as const)("reports a non-object child %p at its index", (value) => {
    expect(parseChildBatchChildren([
      { title: "ok", prompt: "p" },
      value,
    ], "opencode")).toEqual({
      error: "children[1] must be an object with title and prompt.",
    });
  });

  test("reports a missing title at its index", () => {
    expect(parseChildBatchChildren([
      { title: "one", prompt: "p" },
      { title: "two", prompt: "p" },
      { prompt: "p" },
    ], "opencode")).toEqual({ error: "children[2].title is required." });
  });

  test("reports a blank title", () => {
    expect(parseChildBatchChildren([
      { title: "   ", prompt: "p" },
    ], "opencode")).toEqual({ error: "children[0].title is required." });
  });

  test("reports a non-string title", () => {
    expect(parseChildBatchChildren([
      { title: 42, prompt: "p" },
    ], "opencode")).toEqual({ error: "children[0].title must be a string." });
  });

  test("reports a title that is too long at its index", () => {
    expect(parseChildBatchChildren([
      { title: "ok", prompt: "p" },
      { title: "x".repeat(161), prompt: "p" },
    ], "opencode")).toEqual({
      error: "children[1].title is longer than 160 characters.",
    });
  });

  test("accepts a title at the maximum length", () => {
    expect(parseChildBatchChildren([
      { title: "x".repeat(160), prompt: "p" },
    ], "opencode")).toEqual({
      children: [{ title: "x".repeat(160), prompt: "p", engine: null, model: null }],
    });
  });

  test("reports a missing prompt", () => {
    expect(parseChildBatchChildren([
      { title: "title" },
    ], "opencode")).toEqual({ error: "children[0].prompt is required." });
  });

  test("reports a non-string prompt", () => {
    expect(parseChildBatchChildren([
      { title: "title", prompt: 42 },
    ], "opencode")).toEqual({ error: "children[0].prompt must be a string." });
  });

  test("reports an unknown engine and lists every engine", () => {
    expect(parseChildBatchChildren([
      { title: "title", prompt: "p", engine: "unknown" },
    ], "opencode")).toEqual({
      error: "children[0].engine must be one of: mock, opencode, claude, codex, pi, chat, daytona, claude-sdk.",
    });
  });

  test("reports a prompt that is too long", () => {
    expect(parseChildBatchChildren([
      { title: "title", prompt: "x".repeat(4001) },
    ], "opencode")).toEqual({
      error: "children[0].prompt is longer than 4000 characters.",
    });
  });

  test("requires a model when the engine differs from the parent", () => {
    expect(parseChildBatchChildren([
      { title: "title", prompt: "p", engine: "codex", model: "  " },
    ], "opencode")).toEqual({
      error: "children[0].model is required when engine differs from this run's engine (opencode).",
    });
  });

  test("accepts a different engine with a model", () => {
    expect(parseChildBatchChildren([
      { title: "title", prompt: "p", engine: "codex", model: " gpt-5 " },
    ], "opencode")).toEqual({
      children: [{ title: "title", prompt: "p", engine: "codex", model: "gpt-5" }],
    });
  });

  test("accepts the parent engine without a model", () => {
    expect(parseChildBatchChildren([
      { title: "title", prompt: "p", engine: "opencode" },
    ], "opencode")).toEqual({
      children: [{ title: "title", prompt: "p", engine: "opencode", model: null }],
    });
  });

  test("reports the first problem when multiple children are invalid", () => {
    expect(parseChildBatchChildren([
      { prompt: "p" },
      { title: "title" },
    ], "opencode")).toEqual({ error: "children[0].title is required." });
  });

  test("maps valid children exactly as before", () => {
    expect(parseChildBatchChildren([
      { title: " first ", prompt: " prompt " },
      { title: "second", prompt: "p", engine: "  ", model: "  " },
      { title: " third ", prompt: " work ", engine: " codex ", model: " gpt-5 " },
    ], "opencode")).toEqual({
      children: [
        { title: "first", prompt: "prompt", engine: null, model: null },
        { title: "second", prompt: "p", engine: null, model: null },
        { title: "third", prompt: "work", engine: "codex", model: "gpt-5" },
      ],
    });
  });
});
