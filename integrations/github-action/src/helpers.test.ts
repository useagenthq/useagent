import { describe, expect, test } from "bun:test";
import {
  actionShouldFail,
  actionOutputValue,
  commentBody,
  commentNumberForEvent,
  promptForRun,
} from "./helpers";

describe("commentNumberForEvent", () => {
  test("selects issue numbers for issue events", () => {
    expect(commentNumberForEvent("issues", { issue: { number: 17 } })).toBe(17);
    expect(commentNumberForEvent("issue_comment", { issue: { number: 18 } })).toBe(18);
  });

  test("selects pull request numbers for both pull request events", () => {
    expect(commentNumberForEvent("pull_request", { pull_request: { number: 21 } })).toBe(21);
    expect(commentNumberForEvent("pull_request_target", { pull_request: { number: 22 } })).toBe(22);
  });

  test("uses the issue number when issue_comment belongs to a pull request", () => {
    expect(
      commentNumberForEvent("issue_comment", {
        issue: { number: 23, pull_request: { url: "https://api.github.test/pulls/23" } },
      }),
    ).toBe(23);
  });

  test("rejects unsupported, malformed, zero, and missing numbers", () => {
    expect(commentNumberForEvent("push", { issue: { number: 1 } })).toBeNull();
    expect(commentNumberForEvent("issues", null)).toBeNull();
    expect(commentNumberForEvent("issues", [])).toBeNull();
    expect(commentNumberForEvent("issues", { issue: { number: 0 } })).toBeNull();
    expect(commentNumberForEvent("issues", { issue: { number: -1 } })).toBeNull();
    expect(commentNumberForEvent("issues", { issue: { number: 1.5 } })).toBeNull();
    expect(commentNumberForEvent("issues", { issue: { number: "9" } })).toBeNull();
    expect(commentNumberForEvent("pull_request", {})).toBeNull();
  });
});

describe("promptForRun", () => {
  test("removes one leading command word without regard to case", () => {
    expect(promptForRun("/useagent fix the typo")).toBe("fix the typo");
    expect(promptForRun("/useagent\nfix the typo")).toBe("fix the typo");
    expect(promptForRun("/UseAgent fix the typo")).toBe("fix the typo");
  });

  test("does not remove a prefix or non-leading command", () => {
    expect(promptForRun("/useagentfix it")).toBe("/useagentfix it");
    expect(promptForRun("please /useagent fix it")).toBe("please /useagent fix it");
  });

  test("removes only one command", () => {
    expect(promptForRun("/useagent /useagent fix it")).toBe("/useagent fix it");
  });

  test("rejects empty text before dispatch", () => {
    expect(() => promptForRun("   ")).toThrow("The UseAgent prompt is empty.");
    expect(() => promptForRun("/useagent   ")).toThrow("The UseAgent prompt is empty.");
  });
});

test("actionOutputValue uses a non-colliding multiline delimiter and keeps values literal", () => {
  const candidates = ["FIRST", "SECOND"];
  expect(actionOutputValue("result", "one%\r\nFIRST two", () => candidates.shift()!)).toBe(
    "result<<SECOND\none%\r\nFIRST two\nSECOND\n",
  );
});

test("actionShouldFail covers completed, failed, timed out, and comment failure", () => {
  expect(actionShouldFail("completed", false)).toBe(false);
  expect(actionShouldFail("completed", true)).toBe(true);
  expect(actionShouldFail("failed", false)).toBe(true);
  expect(actionShouldFail("timeout", false)).toBe(true);
});

describe("commentBody", () => {
  test("renders each status with a summary and thread link", () => {
    expect(commentBody("completed", "Done.", "https://useagent.test/session/1")).toBe(
      "UseAgent run completed.\n\nDone.\n\nThread: https://useagent.test/session/1",
    );
    expect(commentBody("failed", "Broken.", "https://useagent.test/session/2")).toContain(
      "UseAgent run failed.",
    );
    expect(commentBody("timeout", "Still working.", "https://useagent.test/session/3")).toContain(
      "The run is still going in UseAgent. Follow the thread for the result.",
    );
  });

  test("timeout without a partial summary omits the no-summary claim", () => {
    const body = commentBody("timeout", "", "https://useagent.test/session/timeout");
    expect(body).toBe(
      "The run is still going in UseAgent. Follow the thread for the result.\n\nThread: https://useagent.test/session/timeout",
    );
    expect(body).not.toContain("No summary was returned.");
  });

  test("states plainly that no summary was returned", () => {
    expect(commentBody("completed", "", "https://useagent.test/session/4")).toContain(
      "No summary was returned.",
    );
  });

  test("measures UTF-16 length and never splits a surrogate pair", () => {
    const body = commentBody("completed", "🧪".repeat(70_000), "https://useagent.test/session/5");
    expect(body.length).toBeLessThan(65_536);
    const noteIndex = body.indexOf("\n\nSummary trimmed");
    const lastUnit = body.charCodeAt(noteIndex - 1);
    expect(lastUnit >= 0xd800 && lastUnit <= 0xdbff).toBe(false);
    expect(body).toContain("Summary trimmed to fit GitHub's comment limit.");
    expect(body).toEndWith("Thread: https://useagent.test/session/5");
  });

  test("closes an unbalanced code fence before the trim note", () => {
    const body = commentBody(
      "completed",
      `\`\`\`text\n${"x".repeat(70_000)}`,
      "https://useagent.test/session/6",
    );
    expect(body).toContain("\n```\n\nSummary trimmed to fit GitHub's comment limit.");
    expect(body.length).toBeLessThan(65_536);
  });

  test("does not count an inline triple backtick as a fence opener", () => {
    const body = commentBody(
      "completed",
      `text with inline \`\`\` marker\n${"x".repeat(70_000)}`,
      "https://useagent.test/session/inline",
    );
    expect(body).not.toContain("\n```\n\nSummary trimmed");
  });

  test("closes a four-backtick fence with four backticks", () => {
    const body = commentBody(
      "completed",
      `\`\`\`\`text\n${"x".repeat(70_000)}`,
      "https://useagent.test/session/four",
    );
    expect(body).toContain("\n````\n\nSummary trimmed to fit GitHub's comment limit.");
  });

  test("closes a tilde fence with a matching tilde fence", () => {
    const body = commentBody(
      "completed",
      `~~~text\n${"x".repeat(70_000)}`,
      "https://useagent.test/session/tilde",
    );
    expect(body).toContain("\n~~~\n\nSummary trimmed to fit GitHub's comment limit.");
  });
});
