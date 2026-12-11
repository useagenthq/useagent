"use client";

import {
  RiAlertLine,
  RiArrowDownSLine,
  RiArrowRightSLine,
  RiCheckboxCircleLine,
  RiCloseCircleLine,
  RiComputerLine,
  RiDownloadLine,
  RiExternalLinkLine,
  RiGitPullRequestLine,
  RiSmartphoneLine,
  RiTerminalBoxLine,
  RiVideoLine,
} from "@remixicon/react";
import { useState } from "react";
import { Chip } from "@/components/base/badges/chip";
import { ExpandedImageDialog } from "@/components/session-ui/expanded-image-dialog";
import type {
  ThreadVerificationProof,
  VerificationCommandProof,
  VerificationMediaProof,
  VerificationStatus,
} from "@/lib/verification-proofs";

function statusMeta(status: VerificationStatus): {
  readonly label: string;
  readonly color: "lime" | "rose" | "yellow";
} {
  if (status === "passed") return { label: "Passed", color: "lime" };
  if (status === "failed") return { label: "Failed", color: "rose" };
  return { label: "Incomplete", color: "yellow" };
}

function formatDuration(durationMs: number | null): string | null {
  if (durationMs === null || !Number.isFinite(durationMs) || durationMs < 0) return null;
  if (durationMs < 1_000) return `${Math.round(durationMs)}ms`;
  return `${(durationMs / 1_000).toFixed(2)}s`;
}

function StatusIcon({ status }: { readonly status: VerificationStatus }) {
  if (status === "passed") {
    return <RiCheckboxCircleLine aria-hidden className="size-4 shrink-0 text-status-lime-text" />;
  }
  if (status === "failed") {
    return <RiCloseCircleLine aria-hidden className="size-4 shrink-0 text-status-rose-text" />;
  }
  return <RiAlertLine aria-hidden className="size-4 shrink-0 text-status-yellow-text" />;
}

function CommandProofRow({ command }: { readonly command: VerificationCommandProof }) {
  const [open, setOpen] = useState(command.status === "failed");
  const meta = statusMeta(command.status);
  const duration = formatDuration(command.durationMs);
  const exitText = command.exitCode === null ? "exit unknown" : `exit ${command.exitCode}`;

  return (
    <div
      className="rounded-lg border border-border-button-default bg-background-primary-default"
      data-testid="verification-command-row"
      data-status={command.status}
    >
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        aria-expanded={open}
        className="flex w-full items-center gap-2 px-2.5 py-2 text-left outline-none hover:bg-background-secondary-hover focus-visible:ring-2 focus-visible:ring-border-focus-ring"
      >
        {open ? (
          <RiArrowDownSLine aria-hidden className="size-4 shrink-0 text-text-secondary" />
        ) : (
          <RiArrowRightSLine aria-hidden className="size-4 shrink-0 text-text-secondary" />
        )}
        <StatusIcon status={command.status} />
        <span className="min-w-0 flex-1 truncate font-mono text-caption-1-medium text-text-primary">
          {command.command}
        </span>
        <span className="shrink-0 tabular-nums text-caption-1-regular text-text-tertiary">
          {exitText}
          {duration ? ` · ${duration}` : ""}
        </span>
        <Chip color={meta.color}>{meta.label}</Chip>
      </button>
      {open && (
        <div className="border-t border-border-button-default px-2.5 py-2">
          <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-md bg-background-secondary-default p-2 font-mono text-caption-1-regular text-text-secondary">
            {command.output || "(no output)"}
          </pre>
          {command.outputTruncated && (
            <p className="mt-1 text-caption-2-regular text-text-tertiary">
              Output truncated for brevity.
            </p>
          )}
        </div>
      )}
    </div>
  );
}

function ScreenshotTile({
  item,
  viewportLabel,
}: {
  readonly item: VerificationMediaProof;
  readonly viewportLabel: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const ViewportIcon = item.viewport === "mobile" ? RiSmartphoneLine : RiComputerLine;

  return (
    <div
      className="min-w-0 overflow-hidden rounded-lg border border-border-button-default bg-background-primary-default"
      data-testid={`verification-screenshot-${item.viewport ?? "other"}`}
    >
      <button
        type="button"
        onClick={() => setExpanded(true)}
        aria-label={`Expand ${viewportLabel} screenshot ${item.name}`}
        className="block w-full cursor-zoom-in bg-background-secondary-default outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-border-focus-ring"
      >
        <img
          src={item.previewUrl}
          alt={`${viewportLabel} screenshot: ${item.name}`}
          loading="lazy"
          decoding="async"
          className="max-h-48 w-full object-contain"
        />
      </button>
      <div className="flex items-center gap-2 px-2.5 py-1.5">
        <ViewportIcon aria-hidden className="size-3.5 shrink-0 text-text-secondary" />
        <div className="min-w-0 flex-1">
          <p className="truncate text-caption-1-medium text-text-primary">{viewportLabel}</p>
          <p className="truncate text-caption-2-regular text-text-tertiary">{item.name}</p>
        </div>
        <a
          href={item.downloadUrl}
          download={item.name}
          aria-label={`Download ${item.name}`}
          title={`Download ${item.name}`}
          className="flex size-7 items-center justify-center rounded-md text-text-secondary outline-none hover:bg-background-secondary-hover hover:text-text-primary focus-visible:ring-2 focus-visible:ring-border-focus-ring"
        >
          <RiDownloadLine aria-hidden className="size-3.5" />
        </a>
      </div>
      {expanded && (
        <ExpandedImageDialog
          preview={{ images: [{ src: item.previewUrl, name: item.name }], index: 0 }}
          onClose={() => setExpanded(false)}
        />
      )}
    </div>
  );
}

export function VerificationProofCard({ record }: { readonly record: ThreadVerificationProof }) {
  const { proof } = record;
  const overall = statusMeta(proof.status);
  const prLabel = record.pullRequestNumber
    ? `${record.repository}#${record.pullRequestNumber}`
    : record.repository;
  const hasUiMedia =
    proof.ui.desktopScreenshots.length > 0 ||
    proof.ui.mobileScreenshots.length > 0 ||
    proof.ui.recordings.length > 0;
  const showUiSection = proof.ui.required || hasUiMedia;

  return (
    <section
      aria-label={`Verification proof for ${prLabel}`}
      data-testid="verification-proof-card"
      data-status={proof.status}
      className="space-y-2.5 rounded-xl border border-border-button-default bg-background-secondary-default p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <RiGitPullRequestLine aria-hidden className="size-4 shrink-0 text-text-secondary" />
          <p className="truncate text-body-2-medium text-text-primary">Verification proof</p>
          <Chip color={overall.color}>{overall.label}</Chip>
        </div>
        {record.pullRequestUrl ? (
          <a
            href={record.pullRequestUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 text-caption-1-medium text-text-secondary hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus-ring"
          >
            <span>{prLabel}</span>
            <RiExternalLinkLine aria-hidden className="size-3.5" />
          </a>
        ) : (
          <span className="text-caption-1-regular text-text-tertiary">{prLabel}</span>
        )}
      </div>

      <div className="space-y-1.5">
        <div className="flex items-center gap-1.5 text-caption-1-medium text-text-secondary">
          <RiTerminalBoxLine aria-hidden className="size-3.5" />
          <span>Checks</span>
        </div>
        {proof.commands.length === 0 ? (
          <p className="text-caption-1-regular text-text-tertiary">
            No test or verification commands were recorded for this run.
          </p>
        ) : (
          <div className="space-y-1.5">
            {proof.commands.map((command) => (
              <CommandProofRow key={command.id} command={command} />
            ))}
          </div>
        )}
      </div>

      {showUiSection && (
        <div className="space-y-2 border-t border-border-button-default pt-2.5">
          <p className="text-caption-1-medium text-text-secondary">UI verification</p>
          {(proof.ui.desktopScreenshots.length > 0 || proof.ui.mobileScreenshots.length > 0) && (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {proof.ui.desktopScreenshots.map((item) => (
                <ScreenshotTile key={item.artifactId} item={item} viewportLabel="Desktop" />
              ))}
              {proof.ui.mobileScreenshots.map((item) => (
                <ScreenshotTile
                  key={item.artifactId}
                  item={item}
                  viewportLabel="Mobile (phone width)"
                />
              ))}
            </div>
          )}
          {proof.ui.recordings.length > 0 && (
            <div className="space-y-1">
              {proof.ui.recordings.map((item) => (
                <a
                  key={item.artifactId}
                  href={item.previewUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="flex items-center gap-2 rounded-lg border border-border-button-default bg-background-primary-default px-2.5 py-1.5 text-caption-1-medium text-text-primary hover:bg-background-secondary-hover"
                >
                  <RiVideoLine aria-hidden className="size-4 shrink-0 text-text-secondary" />
                  <span className="min-w-0 flex-1 truncate">{item.name}</span>
                  <RiExternalLinkLine
                    aria-hidden
                    className="size-3.5 shrink-0 text-text-secondary"
                  />
                </a>
              ))}
            </div>
          )}
          {proof.ui.missing.length > 0 && (
            <div
              data-testid="verification-missing-ui"
              className="flex items-center gap-2 rounded-lg border border-border-button-default bg-background-primary-default px-2.5 py-2 text-caption-1-regular text-status-yellow-text"
            >
              <RiAlertLine aria-hidden className="size-4 shrink-0" />
              <span>
                Missing UI verification evidence:{" "}
                {proof.ui.missing
                  .map((m) =>
                    m === "desktop_screenshot"
                      ? "desktop screenshot"
                      : "mobile (phone width) screenshot",
                  )
                  .join(", ")}
                .
              </span>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
