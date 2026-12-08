import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { updateGitHubPullRequestVerificationProof } from "./pr-update";
import { publishFrozenGitHubChange } from "./publisher";
import {
  assembleVerificationProof,
  detectChangedUiFiles,
  isUiFilePath,
  isVerificationCommand,
  type VerificationArtifactInput,
  type VerificationStepInput,
} from "./verification-proof";
import {
  formatVerificationProofMarkdown,
  upsertVerificationProofInPullRequestBody,
  VERIFICATION_PROOF_END_MARKER,
  VERIFICATION_PROOF_START_MARKER,
} from "./verification-proof-format";

const ORG_ID = "org-proof-1";
const RUN_ID = "run-proof-1";
const THREAD_ID = "thread-proof-1";
const BASE_SHA = "a".repeat(40);
const TREE_SHA = "b".repeat(40);
const COMMIT_SHA = "c".repeat(40);
const FIXED_NOW = new Date("2026-12-08T10:00:00.000Z");

function makeStep(overrides: Partial<VerificationStepInput> = {}): VerificationStepInput {
  return {
    id: "step-1",
    runId: RUN_ID,
    idx: 1,
    kind: "command",
    label: "bun run test",
    codeJson: JSON.stringify({
      input: { command: "bun run test" },
      exit_code: 0,
      output: "12 pass, 0 fail",
      duration_ms: 1420,
    }),
    createdAt: new Date("2026-12-08T09:59:00.000Z"),
    ...overrides,
  };
}

function makeArtifact(overrides: Partial<VerificationArtifactInput> = {}): VerificationArtifactInput {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    orgId: ORG_ID,
    userId: "user-1",
    runId: RUN_ID,
    threadId: THREAD_ID,
    name: "settings-desktop.png",
    sourcePath: "/workspace/screenshots/settings-desktop.png",
    contentType: "image/png",
    sizeBytes: 42_000,
    sha256: "d".repeat(64),
    storageKey: "storage-desktop-1",
    previewStorageKey: null,
    workpieceKind: null,
    workpieceState: null,
    workpieceRevision: 0,
    createdAt: new Date("2026-12-08T09:59:30.000Z"),
    ...overrides,
  };
}

describe("verification proof capture and formatting", () => {
  test("1. captures successful test execution and formats readable Markdown", () => {
    const proof = assembleVerificationProof({
      orgId: ORG_ID,
      runId: RUN_ID,
      threadId: THREAD_ID,
      steps: [makeStep()],
      artifacts: [],
      changedFiles: ["backend/src/github/publisher.ts"],
      now: FIXED_NOW,
    });

    expect(proof.status).toBe("passed");
    expect(proof.commands).toHaveLength(1);
    expect(proof.commands[0]).toMatchObject({
      command: "bun run test",
      status: "passed",
      exitCode: 0,
      output: "12 pass, 0 fail",
      outputTruncated: false,
      durationMs: 1420,
    });
    expect(proof.ui.required).toBe(false);
    expect(proof.ui.missing).toEqual([]);

    const md = formatVerificationProofMarkdown(proof);
    expect(md).toContain(VERIFICATION_PROOF_START_MARKER);
    expect(md).toContain(VERIFICATION_PROOF_END_MARKER);
    expect(md).toContain("## Verification Proof (Passed)");
    expect(md).toContain("| **PASS** | `bun run test` | 0 | 1.42s |");
    expect(md).toContain("12 pass, 0 fail");
    expect(md).not.toContain("UI Verification");
  });

  test("strips ANSI escape codes from command output in the PR proof", () => {
    const proof = assembleVerificationProof({
      orgId: ORG_ID,
      runId: RUN_ID,
      threadId: THREAD_ID,
      steps: [
        makeStep({
          codeJson: JSON.stringify({
            input: { command: "bun test" },
            exit_code: 0,
            output:
              "\u001b[31mred warning\u001b[0m \u001b]8;;https://example.test\u001b\\linked text\u001b]8;;\u001b\\",
          }),
        }),
      ],
      artifacts: [],
      changedFiles: ["README.md"],
      now: FIXED_NOW,
    });

    const markdown = formatVerificationProofMarkdown(proof);
    expect(markdown).toContain("red warning linked text");
    expect(markdown).not.toContain("\u001b");
    expect(markdown).not.toContain("https://example.test");
  });

  test("strips an escape character left at the end of truncated output", () => {
    const proof = assembleVerificationProof({
      orgId: ORG_ID,
      runId: RUN_ID,
      threadId: THREAD_ID,
      steps: [makeStep()],
      artifacts: [],
      changedFiles: ["README.md"],
      now: FIXED_NOW,
    });
    const markdown = formatVerificationProofMarkdown({
      ...proof,
      commands: [
        {
          ...proof.commands[0]!,
          output: `${"x".repeat(3_499)}\u001b`,
          outputTruncated: true,
        },
      ],
    });

    expect(markdown).not.toContain("\u001b");
  });

  test("2. never reports a failed test (non-zero exit code) as passed", () => {
    const proof = assembleVerificationProof({
      orgId: ORG_ID,
      runId: RUN_ID,
      threadId: THREAD_ID,
      steps: [
        makeStep({
          id: "step-fail",
          codeJson: JSON.stringify({
            input: { command: "bun test backend/src/auth.test.ts" },
            exit_code: 1,
            output: "FAIL expected 200 to equal 401",
            duration_ms: 850,
          }),
        }),
      ],
      artifacts: [],
      changedFiles: ["backend/src/auth.ts"],
      now: FIXED_NOW,
    });

    expect(proof.status).toBe("failed");
    expect(proof.commands[0]?.status).toBe("failed");
    expect(proof.commands[0]?.exitCode).toBe(1);

    const md = formatVerificationProofMarkdown(proof);
    expect(md).toContain("## Verification Proof (Failed)");
    expect(md).toContain("**FAIL**");
    expect(md).toContain("(exit 1)");
    expect(md).not.toContain("## Verification Proof (Passed)");
  });

  test("3. captures multiple test commands in one run in chronological order", () => {
    const proof = assembleVerificationProof({
      orgId: ORG_ID,
      runId: RUN_ID,
      threadId: THREAD_ID,
      steps: [
        makeStep({
          id: "step-2",
          idx: 2,
          codeJson: JSON.stringify({
            input: { command: "bun run typecheck" },
            exit_code: 0,
            output: "typecheck: 12 passed, 0 failed",
            duration_ms: 4100,
          }),
        }),
        makeStep({
          id: "step-1",
          idx: 1,
          codeJson: JSON.stringify({
            input: { command: "bun run test" },
            exit_code: 0,
            output: "42 pass, 0 fail",
            duration_ms: 1200,
          }),
        }),
        makeStep({
          id: "step-non-verify",
          idx: 3,
          codeJson: JSON.stringify({
            input: { command: "git status" },
            exit_code: 0,
            output: "On branch main",
          }),
        }),
        makeStep({
          id: "step-3",
          idx: 4,
          codeJson: JSON.stringify({
            input: { command: "bun run lint" },
            exit_code: 2,
            output: "Biome found 1 error",
            duration_ms: 300,
          }),
        }),
      ],
      artifacts: [],
      changedFiles: ["backend/src/index.ts"],
      now: FIXED_NOW,
    });

    expect(proof.status).toBe("failed");
    expect(proof.commands.map((c) => c.command)).toEqual([
      "bun run test",
      "bun run typecheck",
      "bun run lint",
    ]);
    expect(proof.commands.map((c) => c.status)).toEqual(["passed", "passed", "failed"]);
  });

  test("4. handles missing desktop and mobile screenshots gracefully for UI changes", () => {
    expect(isUiFilePath("frontend/components/chat/verification-proof-card.tsx")).toBe(true);
    expect(isUiFilePath("frontend/components/chat/verification-proof-card.test.tsx")).toBe(false);
    expect(detectChangedUiFiles([
      "frontend/app/page.tsx",
      "frontend/styles/theme.css",
      "backend/src/app.ts",
    ])).toEqual(["frontend/app/page.tsx", "frontend/styles/theme.css"]);

    const proof = assembleVerificationProof({
      orgId: ORG_ID,
      runId: RUN_ID,
      threadId: THREAD_ID,
      steps: [makeStep()],
      artifacts: [
        makeArtifact({
          id: "22222222-2222-4222-8222-222222222222",
          name: "page-desktop.png",
          sourcePath: "/workspace/out/page-desktop.png",
        }),
      ],
      changedFiles: ["frontend/app/page.tsx"],
      now: FIXED_NOW,
    });

    expect(proof.ui.required).toBe(true);
    expect(proof.ui.desktopScreenshots).toHaveLength(1);
    expect(proof.ui.mobileScreenshots).toHaveLength(0);
    expect(proof.ui.missing).toEqual(["mobile_screenshot"]);
    expect(proof.status).toBe("incomplete");

    const md = formatVerificationProofMarkdown(proof);
    expect(md).toContain("## Verification Proof (Incomplete)");
    expect(md).toContain("### UI Verification");
    expect(md).toContain("Missing UI verification evidence: mobile (phone width) screenshot.");
  });

  test("5. attaches desktop & mobile screenshots for the run and excludes unrelated artifacts", () => {
    const desktop = makeArtifact({
      id: "33333333-3333-4333-8333-333333333333",
      name: "checkout-desktop-1440.png",
      sourcePath: "/root/work/checkout-desktop-1440.png",
    });
    const mobile = makeArtifact({
      id: "44444444-4444-4444-8444-444444444444",
      name: "checkout-mobile-390.png",
      sourcePath: "/root/work/checkout-mobile-390.png",
    });
    const otherRunArtifact = makeArtifact({
      id: "55555555-5555-4555-8555-555555555555",
      runId: "run-other",
      name: "other-desktop.png",
    });
    const otherThreadArtifact = makeArtifact({
      id: "66666666-6666-4666-8666-666666666666",
      threadId: "thread-other",
      name: "other-mobile.png",
    });
    const otherOrgArtifact = makeArtifact({
      id: "77777777-7777-4777-8777-777777777777",
      orgId: "org-other",
      name: "other-org-desktop.png",
    });

    const proof = assembleVerificationProof({
      orgId: ORG_ID,
      runId: RUN_ID,
      threadId: THREAD_ID,
      steps: [makeStep()],
      artifacts: [desktop, mobile, otherRunArtifact, otherThreadArtifact, otherOrgArtifact],
      changedFiles: ["frontend/components/checkout.tsx"],
      now: FIXED_NOW,
    });

    expect(proof.status).toBe("passed");
    expect(proof.ui.missing).toEqual([]);
    expect(proof.ui.desktopScreenshots.map((s) => s.artifactId)).toEqual([desktop.id]);
    expect(proof.ui.mobileScreenshots.map((s) => s.artifactId)).toEqual([mobile.id]);
    // Uses durable artifact URL, never raw sandbox disk path.
    expect(proof.ui.desktopScreenshots[0]?.previewUrl).toBe(`/api/artifacts/${desktop.id}/content`);
    expect(proof.ui.mobileScreenshots[0]?.previewUrl).toBe(`/api/artifacts/${mobile.id}/content`);

    const md = formatVerificationProofMarkdown(proof, { publicBaseUrl: "https://app.useagent.dev" });
    expect(md).toContain(`https://app.useagent.dev/api/artifacts/${desktop.id}/content`);
    expect(md).toContain(`https://app.useagent.dev/api/artifacts/${mobile.id}/content`);
    expect(md).not.toContain("/root/work/");
    expect(md).not.toContain(otherRunArtifact.id);
    expect(md).not.toContain(otherThreadArtifact.id);
    expect(md).not.toContain(otherOrgArtifact.id);
  });

  test("6. PR creation appends verification proof while preserving PR description", async () => {
    const proof = assembleVerificationProof({
      orgId: ORG_ID,
      runId: RUN_ID,
      threadId: THREAD_ID,
      steps: [makeStep()],
      artifacts: [],
      changedFiles: ["README.md"],
      now: FIXED_NOW,
    });
    const content = Buffer.from("hello\n");
    const contentSha = createHash("sha256").update(content).digest("hex");
    let capturedPullBody = "";

    const receipt = await publishFrozenGitHubChange(
      {
        repository: "acme/widget",
        baseSha: BASE_SHA,
        targetBranch: "main",
        headBranch: "useagent/proof-test",
        manifest: {
          version: 1,
          files: [{ path: "README.md", action: "modify", sha256: contentSha, sizeBytes: content.byteLength, mode: "100644" }],
        },
        payload: {
          version: 1,
          files: [{ path: "README.md", mode: "100644", content }],
        },
        commitMessage: "Update README",
        pullRequestTitle: "Update README",
        pullRequestBody: "## Summary\nUpdates documentation for verification.",
        draft: false,
        verificationProof: proof,
      },
      {
        resolveToken: async () => "token-value",
        fetch: async (input, init) => {
          const url = String(input);
          const method = init?.method ?? "GET";
          if (method === "GET" && url.endsWith("/git/ref/heads/main")) {
            return Response.json({ object: { sha: BASE_SHA } });
          }
          if (method === "GET" && url.endsWith("/git/ref/heads/useagent%2Fproof-test")) {
            return new Response(null, { status: 404 });
          }
          if (method === "GET" && url.includes(`/git/commits/${BASE_SHA}`)) {
            return Response.json({ sha: BASE_SHA, tree: { sha: TREE_SHA } });
          }
          if (method === "POST" && url.endsWith("/git/blobs")) {
            return Response.json({ sha: "1".repeat(40) });
          }
          if (method === "POST" && url.endsWith("/git/trees")) {
            return Response.json({ sha: TREE_SHA });
          }
          if (method === "POST" && url.endsWith("/git/commits")) {
            return Response.json({ sha: COMMIT_SHA });
          }
          if (method === "POST" && url.endsWith("/git/refs")) {
            return Response.json({ ref: "refs/heads/useagent/proof-test" }, { status: 201 });
          }
          if (method === "POST" && url.endsWith("/pulls")) {
            const payload = JSON.parse(String(init?.body ?? "{}")) as { body?: string };
            capturedPullBody = payload.body ?? "";
            return Response.json({
              number: 77,
              html_url: "https://github.com/acme/widget/pull/77",
            });
          }
          return new Response("not found", { status: 404 });
        },
      },
    );

    expect(receipt.pullRequestNumber).toBe(77);
    expect(capturedPullBody).toContain("## Summary\nUpdates documentation for verification.");
    expect(capturedPullBody).toContain(VERIFICATION_PROOF_START_MARKER);
    expect(capturedPullBody).toContain("`bun run test`");
    expect(capturedPullBody).toContain(VERIFICATION_PROOF_END_MARKER);
  });

  test("7. PR update replaces existing proof section cleanly without duplicating", async () => {
    const firstProof = assembleVerificationProof({
      orgId: ORG_ID,
      runId: RUN_ID,
      threadId: THREAD_ID,
      steps: [
        makeStep({
          codeJson: JSON.stringify({
            input: { command: "bun run test" },
            exit_code: 1,
            output: "1 failed",
          }),
        }),
      ],
      artifacts: [],
      changedFiles: ["backend/src/app.ts"],
      now: FIXED_NOW,
    });
    const secondProof = assembleVerificationProof({
      orgId: ORG_ID,
      runId: RUN_ID,
      threadId: THREAD_ID,
      steps: [
        makeStep({
          codeJson: JSON.stringify({
            input: { command: "bun run test" },
            exit_code: 0,
            output: "all 25 tests passed",
          }),
        }),
      ],
      artifacts: [],
      changedFiles: ["backend/src/app.ts"],
      now: new Date("2026-12-08T10:05:00.000Z"),
    });

    const initialBody = upsertVerificationProofInPullRequestBody(
      "## Summary\nOriginal PR description.\n\n## Notes\nReviewer checklist.",
      formatVerificationProofMarkdown(firstProof),
    );
    expect(initialBody).toContain("## Verification Proof (Failed)");

    let patchedBody = "";
    const result = await updateGitHubPullRequestVerificationProof(
      {
        repository: "acme/widget",
        pullRequestNumber: 77,
        verificationProof: secondProof,
      },
      {
        resolveToken: async () => "token-value",
        fetch: async (_input, init) => {
          const method = init?.method ?? "GET";
          if (method === "GET") {
            return Response.json({
              number: 77,
              html_url: "https://github.com/acme/widget/pull/77",
              body: initialBody,
            });
          }
          if (method === "PATCH") {
            const parsed = JSON.parse(String(init?.body ?? "{}")) as { body?: string };
            patchedBody = parsed.body ?? "";
            return Response.json({
              number: 77,
              html_url: "https://github.com/acme/widget/pull/77",
              body: patchedBody,
            });
          }
          return new Response("unexpected", { status: 400 });
        },
      },
    );

    expect(result.pullRequestNumber).toBe(77);
    expect(patchedBody).toContain("## Summary\nOriginal PR description.");
    expect(patchedBody).toContain("## Notes\nReviewer checklist.");
    expect(patchedBody).toContain("## Verification Proof (Passed)");
    expect(patchedBody).toContain("all 25 tests passed");
    expect(patchedBody).not.toContain("1 failed");
    // Exactly one start marker and one end marker (zero duplicates).
    expect(patchedBody.split(VERIFICATION_PROOF_START_MARKER)).toHaveLength(2);
    expect(patchedBody.split(VERIFICATION_PROOF_END_MARKER)).toHaveLength(2);
  });

  test("bounds an oversized proof without truncating a long PR description", () => {
    const existingBody = `## Summary\n${"author-authored text!".repeat(3_090)}`;
    const oversizedProof = [
      VERIFICATION_PROOF_START_MARKER,
      "## Verification Proof (Passed)",
      "proof detail ".repeat(10_000),
      VERIFICATION_PROOF_END_MARKER,
    ].join("\n");

    const body = upsertVerificationProofInPullRequestBody(existingBody, oversizedProof);

    expect(body).toBe(existingBody);
    expect(body.length).toBeLessThanOrEqual(65_000);
    expect(body).not.toContain(VERIFICATION_PROOF_START_MARKER);
  });

  test("truncates an oversized proof to the space left by a long PR description", () => {
    const existingBody = `## Summary\n${"author-authored text!".repeat(3_000)}`;
    const oversizedProof = [
      VERIFICATION_PROOF_START_MARKER,
      "## Verification Proof (Passed)",
      "proof detail ".repeat(10_000),
      VERIFICATION_PROOF_END_MARKER,
    ].join("\n");

    const body = upsertVerificationProofInPullRequestBody(existingBody, oversizedProof);

    expect(body.startsWith(existingBody)).toBe(true);
    expect(body.length).toBeLessThanOrEqual(65_000);
    expect(body).toContain(VERIFICATION_PROOF_START_MARKER);
    expect(body).toContain("_[Verification proof truncated to fit PR limit]_");
    expect(body).toContain(VERIFICATION_PROOF_END_MARKER);
  });

  test("8. redacts org secrets and inline credentials from commands and outputs", () => {
    const orgSecret = "super-secret-org-value-987654";
    const ghToken = "ghp_1234567890abcdefghij1234567890";
    const proof = assembleVerificationProof({
      orgId: ORG_ID,
      runId: RUN_ID,
      threadId: THREAD_ID,
      secretValues: [orgSecret],
      steps: [
        makeStep({
          codeJson: JSON.stringify({
            input: {
              command: `API_KEY=${orgSecret} bun run test --token ${ghToken}`,
            },
            exit_code: 0,
            output: `Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NSJ9.signature12345\nsecret=${orgSecret}\nkey=${ghToken}`,
          }),
        }),
      ],
      artifacts: [],
      changedFiles: ["backend/src/index.ts"],
      now: FIXED_NOW,
    });

    expect(proof.commands[0]?.command).not.toContain(orgSecret);
    expect(proof.commands[0]?.command).not.toContain(ghToken);
    expect(proof.commands[0]?.command).toContain("<redacted>");
    expect(proof.commands[0]?.output).not.toContain(orgSecret);
    expect(proof.commands[0]?.output).not.toContain(ghToken);
    expect(proof.commands[0]?.output).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(proof.commands[0]?.output).toContain("<redacted>");

    const md = formatVerificationProofMarkdown(proof);
    expect(md).not.toContain(orgSecret);
    expect(md).not.toContain(ghToken);
  });

  test("redacts secrets in artifact names before they enter the public proof", () => {
    const orgSecret = "org-secret-name-987";
    const artifact = makeArtifact({
      name: `desktop-${orgSecret}.png`,
      sourcePath: `/workspace/${orgSecret}.png`,
    });
    const proof = assembleVerificationProof({
      orgId: ORG_ID,
      runId: RUN_ID,
      threadId: THREAD_ID,
      secretValues: [orgSecret],
      steps: [makeStep()],
      artifacts: [artifact],
      changedFiles: ["frontend/app/page.tsx"],
      now: FIXED_NOW,
    });
    const markdown = formatVerificationProofMarkdown(proof);

    expect(proof.ui.desktopScreenshots[0]?.name).not.toContain(orgSecret);
    expect(markdown).not.toContain(orgSecret);
  });

  test("recognizes common verification commands", () => {
    expect(isVerificationCommand("bun test")).toBe(true);
    expect(isVerificationCommand("bun run typecheck")).toBe(true);
    expect(isVerificationCommand("pytest -q")).toBe(true);
    expect(isVerificationCommand("cargo test")).toBe(true);
    expect(isVerificationCommand("ls -la")).toBe(false);
  });
});
