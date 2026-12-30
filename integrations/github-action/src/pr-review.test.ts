import { describe, expect, test } from "bun:test";
import {
  buildBoundedDiffContext,
  buildPrReviewPrompt,
  findingFingerprint,
  findingMarker,
  isCommitAlreadyReviewed,
  MAX_DIFF_CHARS,
  parsePatchValidLines,
  parseReviewFindings,
  reviewShaMarker,
} from "./pr-review";

describe("parsePatchValidLines", () => {
  test("extracts right-side line numbers from unified diff hunks", () => {
    const patch = [
      "@@ -10,4 +10,5 @@ function demo() {",
      " const a = 1;",
      "-const b = 2;",
      "+const b = 3;",
      "+const c = 4;",
      " return a + b + c;",
    ].join("\n");

    const lines = parsePatchValidLines(patch);
    expect([...lines]).toEqual([10, 11, 12, 13]);
  });
});

describe("isCommitAlreadyReviewed", () => {
  test("detects already reviewed commit by SHA marker or commit_id", () => {
    const sha = "11111112222222";
    expect(
      isCommitAlreadyReviewed(
        sha,
        [{ id: 1, body: `Done\n${reviewShaMarker(sha)}`, user: { type: "Bot" } }],
        [],
      ),
    ).toBe(true);
    expect(
      isCommitAlreadyReviewed(
        sha,
        [{ id: 2, commit_id: sha, body: "<!-- useagent-pr-review:sha=other -->", user: { type: "Bot" } }],
        [],
      ),
    ).toBe(true);
    expect(
      isCommitAlreadyReviewed(
        sha,
        [{ id: 3, commit_id: "9999999aaaaaaa", body: reviewShaMarker("9999999aaaaaaa"), user: { type: "Bot" } }],
        [],
      ),
    ).toBe(false);
    expect(
      isCommitAlreadyReviewed(sha, [{ id: 4, body: reviewShaMarker(sha), user: { type: "User" } }], []),
    ).toBe(false);
    expect(
      isCommitAlreadyReviewed(
        sha,
        [],
        [{ id: 5, path: "src/auth.ts", body: reviewShaMarker(sha), user: { type: "User" } }],
      ),
    ).toBe(false);
  });
});

describe("parseReviewFindings", () => {
  const files = [
    {
      filename: "src/auth.ts",
      status: "modified",
      additions: 3,
      deletions: 1,
      patch: "@@ -10,2 +10,4 @@\n const x = 1;\n+const token = req.query.token;\n+if (!token) return;\n+eval(token);",
    },
  ];

  test("keeps only high-severity findings on valid diff lines and caps at maxFindings", () => {
    const answer = [
      "Here is the review:",
      "```json",
      JSON.stringify({
        summary: "Found critical injection.",
        findings: [
          { severity: "high", path: "src/auth.ts", line: 13, title: "Code injection", body: "Avoid eval on user input." },
          { severity: "low", path: "src/auth.ts", line: 11, title: "Style", body: "Rename variable." },
          { severity: "medium", path: "src/auth.ts", line: 12, title: "Medium", body: "Consider logging." },
          { severity: "high", path: "src/auth.ts", line: 99, title: "Out of diff", body: "Line 99 is not in hunk." },
          { severity: "high", path: "src/other.ts", line: 5, title: "Unchanged file", body: "Not in PR." },
          { severity: "critical", path: "src/auth.ts", line: 11, title: "Token in query", body: "Do not pass tokens in query params." },
        ],
      }),
      "```",
    ].join("\n");

    const parsed = parseReviewFindings(answer, { files, maxFindings: 1 });
    expect(parsed.summary).toBe("Found critical injection.");
    expect(parsed.findings).toHaveLength(1);
    expect(parsed.findings[0]).toMatchObject({
      severity: "high",
      path: "src/auth.ts",
      line: 13,
      title: "Code injection",
    });
    expect(parsed.truncatedCount).toBe(1);
    expect(parsed.skippedCount).toBe(4);
  });

  test("deduplicates against existing PR review comments", () => {
    const fp = findingFingerprint("src/auth.ts", 13, "Code injection", "Avoid eval on user input.");
    const answer = JSON.stringify({
      summary: "Repeated finding",
      findings: [
        { severity: "high", path: "src/auth.ts", line: 13, title: "Code injection", body: "Avoid eval on user input." },
      ],
    });

    const parsed = parseReviewFindings(answer, {
      files,
      existingComments: [
        {
          id: 10,
          path: "src/auth.ts",
          line: 13,
          body: `**[High] Code injection**\n\n${findingMarker(fp)}`,
          user: { type: "Bot" },
        },
      ],
    });
    expect(parsed.findings).toHaveLength(0);
    expect(parsed.skippedCount).toBe(1);
  });

  test("does not deduplicate findings against a user-authored marker", () => {
    const fp = findingFingerprint("src/auth.ts", 13, "Code injection", "Avoid eval on user input.");
    const answer = JSON.stringify({
      summary: "Repeated finding",
      findings: [
        { severity: "high", path: "src/auth.ts", line: 13, title: "Code injection", body: "Avoid eval on user input." },
      ],
    });

    const parsed = parseReviewFindings(answer, {
      files,
      existingComments: [
        {
          id: 11,
          path: "src/auth.ts",
          line: 13,
          body: `Forged marker\n${findingMarker(fp)}`,
          user: { type: "User" },
        },
      ],
    });

    expect(parsed.findings).toHaveLength(1);
  });
});

describe("buildBoundedDiffContext", () => {
  test("bounds large diffs and redacts secrets", () => {
    const bigPatch = `+const secret = "ghp_1234567890abcdef1234567890";\n` + "+x".repeat(MAX_DIFF_CHARS + 5_000);
    const context = buildBoundedDiffContext([
      { filename: "src/big.ts", status: "modified", additions: 1000, deletions: 0, patch: bigPatch },
    ]);
    expect(context.length).toBeLessThanOrEqual(MAX_DIFF_CHARS + 500);
    expect(context).not.toContain("ghp_1234567890abcdef1234567890");
    expect(context).toContain("diff truncated");
  });
});

test("redacts the full PR description before applying its prompt limit", () => {
  const privateKeyMaterial = "private-key-material\n".repeat(400);
  const privateKey = `-----BEGIN RSA PRIVATE KEY-----\n${privateKeyMaterial}-----END RSA PRIVATE KEY-----`;
  const prompt = buildPrReviewPrompt(
    "useagenthq/useagent",
    {
      number: 42,
      title: "Review this change",
      body: `Description\n${privateKey}\nEnd`,
      headSha: "a".repeat(40),
      headRef: "feature",
      baseRef: "main",
      headRepoFullName: "useagenthq/useagent",
      baseRepoFullName: "useagenthq/useagent",
      state: "open",
    },
    [],
    10,
  );

  expect(prompt).not.toContain(privateKeyMaterial);
  expect(prompt).toContain("[REDACTED_PRIVATE_KEY]");
});
