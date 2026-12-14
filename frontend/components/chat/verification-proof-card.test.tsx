import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  parseThreadVerificationProof,
  type ThreadVerificationProof,
} from "@/lib/verification-proofs";
import { VerificationProofCard } from "./verification-proof-card";

function sampleRecord(overrides: Partial<ThreadVerificationProof> = {}): ThreadVerificationProof {
  return {
    id: "receipt-1",
    runId: "run-1",
    threadId: "thread-1",
    repository: "acme/widget",
    headBranch: "useagent/ui-update",
    targetBranch: "main",
    pullRequestNumber: 42,
    pullRequestUrl: "https://github.com/acme/widget/pull/42",
    pullRequestTitle: "Polish settings page",
    state: "published",
    publishedAt: "2026-12-08T10:00:00.000Z",
    proof: {
      version: 1,
      runId: "run-1",
      threadId: "thread-1",
      status: "passed",
      generatedAt: "2026-12-08T10:00:00.000Z",
      commands: [
        {
          id: "step-1",
          command: "bun run test",
          status: "passed",
          exitCode: 0,
          output: "18 pass, 0 fail",
          outputTruncated: false,
          executedAt: "2026-12-08T09:59:30.000Z",
          durationMs: 1240,
        },
      ],
      ui: {
        required: false,
        changedUiFiles: [],
        desktopScreenshots: [],
        mobileScreenshots: [],
        recordings: [],
        missing: [],
      },
    },
    ...overrides,
  };
}

describe("VerificationProofCard", () => {
  test("renders passed test execution with PR link and exit code", () => {
    const html = renderToStaticMarkup(<VerificationProofCard record={sampleRecord()} />);

    expect(html).toContain("Verification proof");
    expect(html).toContain("Passed");
    expect(html).toContain("acme/widget#42");
    expect(html).toContain("https://github.com/acme/widget/pull/42");
    expect(html).toContain("bun run test");
    expect(html).toContain("exit 0");
    expect(html).toContain("1.24s");
  });

  test("renders failed tests with failure status and expanded failure output", () => {
    const record = sampleRecord({
      proof: {
        ...sampleRecord().proof,
        status: "failed",
        commands: [
          {
            id: "step-fail",
            command: "bun test frontend/components/chat/verification-proof-card.test.tsx",
            status: "failed",
            exitCode: 1,
            output: "AssertionError: expected true to be false",
            outputTruncated: false,
            executedAt: "2026-12-08T09:59:45.000Z",
            durationMs: 650,
          },
        ],
      },
    });
    const html = renderToStaticMarkup(<VerificationProofCard record={record} />);

    expect(html).toContain('data-status="failed"');
    expect(html).toContain("Failed");
    expect(html).toContain("exit 1");
    expect(html).toContain("AssertionError: expected true to be false");
    expect(html).not.toContain(">Passed<");
  });

  test("renders desktop and mobile screenshots using durable artifact URLs", () => {
    const record = sampleRecord({
      proof: {
        ...sampleRecord().proof,
        status: "passed",
        ui: {
          required: true,
          changedUiFiles: ["frontend/app/settings/page.tsx"],
          desktopScreenshots: [
            {
              artifactId: "art-desktop-1",
              runId: "run-1",
              threadId: "thread-1",
              name: "settings-desktop.png",
              contentType: "image/png",
              sizeBytes: 34_000,
              sha256: "a".repeat(64),
              previewUrl: "/api/artifacts/art-desktop-1/content",
              downloadUrl: "/api/artifacts/art-desktop-1/content?download=1",
              kind: "screenshot",
              viewport: "desktop",
              createdAt: "2026-12-08T09:59:50.000Z",
            },
          ],
          mobileScreenshots: [
            {
              artifactId: "art-mobile-1",
              runId: "run-1",
              threadId: "thread-1",
              name: "settings-mobile.png",
              contentType: "image/png",
              sizeBytes: 21_000,
              sha256: "b".repeat(64),
              previewUrl: "/api/artifacts/art-mobile-1/content",
              downloadUrl: "/api/artifacts/art-mobile-1/content?download=1",
              kind: "screenshot",
              viewport: "mobile",
              createdAt: "2026-12-08T09:59:52.000Z",
            },
          ],
          recordings: [],
          missing: [],
        },
      },
    });

    const html = renderToStaticMarkup(<VerificationProofCard record={record} />);

    expect(html).toContain("UI verification");
    expect(html).toContain('data-testid="verification-screenshot-desktop"');
    expect(html).toContain('data-testid="verification-screenshot-mobile"');
    expect(html).toContain("/api/artifacts/art-desktop-1/content");
    expect(html).toContain("/api/artifacts/art-mobile-1/content");
    expect(html).toContain("Desktop");
    expect(html).toContain("Mobile (phone width)");
    expect(html).not.toContain('data-testid="verification-missing-ui"');
  });

  test("renders missing screenshots note when UI verification evidence is incomplete", () => {
    const record = sampleRecord({
      proof: {
        ...sampleRecord().proof,
        status: "incomplete",
        ui: {
          required: true,
          changedUiFiles: ["frontend/app/settings/page.tsx"],
          desktopScreenshots: [],
          mobileScreenshots: [],
          recordings: [],
          missing: ["desktop_screenshot", "mobile_screenshot"],
        },
      },
    });

    const html = renderToStaticMarkup(<VerificationProofCard record={record} />);

    expect(html).toContain("Incomplete");
    expect(html).toContain('data-testid="verification-missing-ui"');
    expect(html).toContain(
      "Missing UI verification evidence: desktop screenshot, mobile (phone width) screenshot.",
    );
  });

  test("parses wire payload defensively and drops malformed records", () => {
    const valid = parseThreadVerificationProof({
      id: "receipt-1",
      run_id: "run-1",
      thread_id: "thread-1",
      repository: "acme/widget",
      head_branch: "useagent/fix",
      target_branch: "main",
      pull_request_number: 19,
      pull_request_url: "https://github.com/acme/widget/pull/19",
      pull_request_title: "Fix layout",
      state: "published",
      published_at: "2026-12-08T10:00:00.000Z",
      proof: sampleRecord().proof,
    });
    expect(valid).not.toBeNull();
    expect(valid?.pullRequestNumber).toBe(19);
    expect(valid?.proof.commands).toHaveLength(1);

    expect(parseThreadVerificationProof({ id: "bad" })).toBeNull();
    expect(parseThreadVerificationProof(null)).toBeNull();
  });
});
