import { describe, expect, test } from "bun:test";
import { isShortAcknowledgement } from "./worker-turn-context";

describe("isShortAcknowledgement", () => {
  test("matches unambiguous acknowledgements and emoji reactions", () => {
    for (const prompt of [
      "ok",
      "Okay!",
      "ok, thanks!",
      "thanks",
      "thank you.",
      "sounds good!",
      "looks good",
      "LGTM",
      "got it.",
      "All right!",
      "👍",
    ]) {
      expect(isShortAcknowledgement(prompt)).toBe(true);
    }
  });

  test("rejects short imperatives, questions, and blank input", () => {
    for (const prompt of [
      "deploy",
      "deploy it",
      "deploy prod",
      "rollback",
      "run demo",
      "make a demo",
      "record demo",
      "ship it",
      "triage bug",
      "pr review",
      "run qa",
      "send email",
      "create cron",
      "go ahead",
      "ok?",
      "what?",
      "",
      "   ",
    ]) {
      expect(isShortAcknowledgement(prompt)).toBe(false);
    }
  });
});
