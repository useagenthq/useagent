"use client";

import { useRouter } from "next/navigation";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { formatOutbound, sendsDataOut } from "@/app/(library)/skills/outbound-summary";
import type { PublicSkillRef } from "@/app/(library)/skills/public-repo-ref";
import {
  importSkillPaths,
  type SkillImportCandidate,
  SkillImportRequestError,
  scanSkillImports,
  skillScanErrorMessage,
} from "@/app/(library)/skills/skills-api";
import { Button, ButtonLink } from "@/components/base/buttons/button";
import { Radio, RadioGroup } from "@/components/base/radio/radio";
import { cx } from "@/utils/cx";

const OUTBOUND_WARNING = "This skill may send data out. Check it before you use it.";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function formatSkillFiles(files: string[], truncated: boolean | undefined): string {
  return `${files.join(", ")}${truncated ? " and more" : ""}`;
}

function candidateAtFolder(candidate: SkillImportCandidate, folder: string): boolean {
  const parts = candidate.path.split("/");
  const fileName = parts.pop() ?? "";
  return fileName.toLowerCase() === "skill.md" && parts.join("/") === folder;
}

function candidateBelowFolder(candidate: SkillImportCandidate, folder: string): boolean {
  const prefix = folder ? `${folder}/` : "";
  return candidate.path.startsWith(prefix) && !candidateAtFolder(candidate, folder);
}

function skippedAtFolder(path: string, folder: string): boolean {
  const parts = path.split("/");
  const fileName = parts.pop() ?? "";
  return fileName.toLowerCase() === "skill.md" && parts.join("/") === folder;
}

function skippedBelowFolder(path: string, folder: string): boolean {
  const prefix = folder ? `${folder}/` : "";
  return path.startsWith(prefix) && !skippedAtFolder(path, folder);
}

export function SkillPreviewCard({
  candidate,
  importedFromDefaultBranch = false,
  importing,
  error,
  onUse,
  titleAsHeading2 = false,
  scanTruncated = false,
  scanHasSkipped = false,
}: {
  candidate: SkillImportCandidate;
  importedFromDefaultBranch?: boolean;
  importing: boolean;
  error: string | null;
  onUse: () => void;
  titleAsHeading2?: boolean;
  scanTruncated?: boolean;
  scanHasSkipped?: boolean;
}) {
  const outbound = formatOutbound(candidate.outbound);
  const maySendDataOut = sendsDataOut(candidate.outbound);
  const outboundId = useId();
  const outboundWarningId = useId();
  const useDescription =
    [outbound ? outboundId : null, maySendDataOut ? outboundWarningId : null]
      .filter(Boolean)
      .join(" ") || undefined;

  return (
    <section className="rounded-2xl border border-border-button-default bg-background-primary-default p-5 shadow-sm">
      <p className="text-mono-label text-text-tertiary">Skill preview</p>
      {titleAsHeading2 ? (
        <h2 className="mt-1 text-title-1-medium text-text-primary">{candidate.name}</h2>
      ) : (
        <h1 className="mt-1 text-title-1-medium text-text-primary">{candidate.name}</h1>
      )}
      <p className="mt-2 text-body-2-regular text-text-secondary">{candidate.description}</p>
      <dl className="mt-4 grid gap-2 text-caption-1-regular">
        <div className="flex gap-2">
          <dt className="text-text-tertiary">Path</dt>
          <dd className="break-all text-text-primary">{candidate.path}</dd>
        </div>
        <div className="flex gap-2">
          <dt className="text-text-tertiary">Size</dt>
          <dd className="text-text-primary">{formatBytes(candidate.sizeBytes)}</dd>
        </div>
        {candidate.allowedTools !== undefined ? (
          <div className="flex gap-2">
            <dt className="text-text-tertiary">Tools</dt>
            <dd
              className={cx(
                "min-w-0 break-all",
                candidate.allowedTools?.length ? "text-text-primary" : "text-text-tertiary",
              )}
            >
              {candidate.allowedTools?.length
                ? `${candidate.allowedTools.join(", ")}${candidate.allowedToolsTruncated ? " and more" : ""}`
                : candidate.allowedTools === null
                  ? "Not listed in SKILL.md"
                  : "None requested"}
            </dd>
          </div>
        ) : null}
        {candidate.files !== undefined ? (
          <div className="flex gap-2">
            <dt className="shrink-0 text-text-tertiary">
              Files ({candidate.files.length}
              {candidate.filesTruncated ? "+" : ""})
            </dt>
            <dd className="min-w-0 break-all text-text-primary">
              {formatSkillFiles(candidate.files, candidate.filesTruncated)}
            </dd>
          </div>
        ) : null}
        {outbound ? (
          <div>
            <dt className="sr-only">Outbound details</dt>
            <dd
              id={outboundId}
              className={cx(
                "break-words text-caption-1-regular",
                maySendDataOut ? "text-status-yellow-text" : "text-text-tertiary",
              )}
            >
              {outbound}
            </dd>
          </div>
        ) : null}
      </dl>
      {candidate.alreadyImported ? (
        <div className="mt-3 text-caption-1-medium text-text-secondary">
          <p>Already in your library</p>
          <p className="mt-1">
            Using it updates your library copy to the latest version on GitHub.
          </p>
        </div>
      ) : null}
      <p className="mt-4 text-caption-1-regular text-text-tertiary">
        Only SKILL.md is imported today. Bundled files are not included.
      </p>
      {importedFromDefaultBranch ? (
        <p className="mt-2 text-caption-1-regular text-text-tertiary">
          Imported from the default branch.
        </p>
      ) : null}
      {error ? (
        <p className="mt-3 text-caption-1-regular text-text-error-primary">{error}</p>
      ) : null}
      {maySendDataOut ? (
        <p
          id={outboundWarningId}
          className="mt-4 text-caption-1-regular text-status-yellow-text"
        >
          {OUTBOUND_WARNING}
        </p>
      ) : null}
      <div className="mt-4 flex items-center gap-2">
        <Button
          size="small"
          disabled={importing}
          onClick={onUse}
          aria-describedby={useDescription}
        >
          {importing ? "Importing..." : "Use this skill"}
        </Button>
        {importing ? (
          <Button variant="secondary" size="small" disabled>
            Cancel
          </Button>
        ) : (
          <ButtonLink href="/skills" variant="secondary" size="small">
            Cancel
          </ButtonLink>
        )}
      </div>
      <ScanWarnings truncated={scanTruncated} hasSkipped={scanHasSkipped} />
    </section>
  );
}

export function UseSkillClient({
  skillRef,
  navigation,
}: {
  skillRef: PublicSkillRef | null;
  /** Testable navigation seam; the route uses the App Router by default. */
  navigation?: { replace: (path: string) => void };
}) {
  const router = useRouter();
  const [candidates, setCandidates] = useState<SkillImportCandidate[]>([]);
  const [selectedPath, setSelectedPath] = useState("");
  const [scanning, setScanning] = useState(Boolean(skillRef));
  const [scanMessage, setScanMessage] = useState<string | null>(null);
  const [scanRepo, setScanRepo] = useState<string | null>(null);
  const [scanTruncated, setScanTruncated] = useState(false);
  const [scanHasSkipped, setScanHasSkipped] = useState(false);
  const [scanResultKey, setScanResultKey] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [importMessage, setImportMessage] = useState<string | null>(null);
  const generation = useRef(0);
  const repo = skillRef?.repo ?? null;
  const linkedKey = skillRef?.linkedPath ? skillRef.linkedPath.join("/") : null;
  const requestKey = JSON.stringify([repo, linkedKey]);

  useLayoutEffect(
    () => () => {
      generation.current += 1;
    },
    [repo, linkedKey],
  );

  useEffect(() => {
    const current = ++generation.current;
    const linkedPath = linkedKey === null ? null : linkedKey.split("/");
    setCandidates([]);
    setSelectedPath("");
    setScanMessage(null);
    setScanRepo(null);
    setScanTruncated(false);
    setScanHasSkipped(false);
    setImportMessage(null);
    setImporting(false);
    if (!repo) {
      setScanning(false);
      return;
    }
    setScanning(true);
    void scanSkillImports(repo)
      .then((scan) => {
        if (generation.current !== current) return;
        setScanRepo(scan.repo);
        // The first segment is the ref. The rest is read as a folder on the default branch,
        // so a branch name containing slashes reads a different folder that may or may not exist.
        const folder = linkedPath === null ? null : linkedPath.slice(1).join("/");
        const directMatches =
          folder === null
            ? []
            : scan.candidates.filter((candidate) => candidateAtFolder(candidate, folder));
        const directSkipped =
          folder === null
            ? null
            : scan.skipped.find((item) => skippedAtFolder(item.path, folder));
        const skippedBelow =
          folder === null
            ? scan.skipped
            : scan.skipped.filter((item) => skippedBelowFolder(item.path, folder));
        const matches =
          linkedPath === null
            ? scan.candidates
            : directSkipped
              ? []
              : directMatches.length > 0
                ? directMatches
                : scan.truncated
                  ? []
                  : folder === null
                    ? []
                    : scan.candidates.filter((candidate) =>
                        candidateBelowFolder(candidate, folder),
                      );
        const matchesComeFromList =
          linkedPath === null || (directMatches.length === 0 && matches.length > 0);
        setCandidates(matches);
        setScanTruncated(matchesComeFromList && scan.truncated);
        setScanHasSkipped(
          matchesComeFromList && skippedBelow.length > 0 && !directSkipped,
        );
        setScanResultKey(requestKey);
        if (matches.length === 1) setSelectedPath(matches[0]?.path ?? "");
        if (matches.length === 0) {
          const linkedFolder = folder ?? linkedPath?.slice(1).join("/") ?? "";
          if (directSkipped) {
            setScanMessage(
              `The SKILL.md file in ${linkedFolder || "the repository root"} was skipped for exceeding the size cap.`,
            );
          } else if (scan.truncated) {
            setScanMessage(
              "The repository listing was truncated; the skill may exist but could not be listed.",
            );
          } else if (skippedBelow.length > 0) {
            setScanMessage(
              folder
                ? `Every SKILL.md file in ${folder} was skipped for exceeding the size cap.`
                : `Every SKILL.md file in ${scan.repo} was skipped for exceeding the size cap.`,
            );
          } else if (linkedPath === null) {
            setScanMessage(`No SKILL.md files found in ${scan.repo}.`);
          } else {
            setScanMessage(
              `No SKILL.md file found in ${linkedFolder || "the repository root"}. Only the default branch is read.`,
            );
          }
        }
      })
      .catch((error: unknown) => {
        if (generation.current !== current) return;
        const status = error instanceof SkillImportRequestError ? error.status : 0;
        const message =
          error instanceof SkillImportRequestError ? (error.responseMessage ?? "") : "";
        setScanMessage(skillScanErrorMessage(repo, status, message));
        setScanResultKey(requestKey);
      })
      .finally(() => {
        if (generation.current === current) setScanning(false);
      });
  }, [repo, linkedKey, requestKey]);

  const selected = candidates.find((candidate) => candidate.path === selectedPath) ?? null;

  const useSkill = async () => {
    if (!skillRef || !selected || importing) return;
    const current = generation.current;
    setImporting(true);
    setImportMessage(null);
    try {
      const result = await importSkillPaths(scanRepo ?? skillRef.repo, [selected.path]);
      if (generation.current !== current) return;
      const outcome = result.results.find((item) => item.path === selected.path);
      if (outcome?.skillId) {
        (navigation ?? router).replace(`/agent/new?skill=${encodeURIComponent(outcome.skillId)}`);
        return;
      }
      setImportMessage(
        outcome?.action === "skipped"
          ? "This skill was skipped and was not added to your library."
          : "This skill could not be opened. Try again in a moment.",
      );
    } catch {
      if (generation.current === current) {
        setImportMessage("Could not import this skill. Try again in a moment.");
      }
    } finally {
      if (generation.current === current) setImporting(false);
    }
  };

  // One live region for the page, kept mounted across links and from "Scanning repository..." to
  // the result. The render before the scan effect runs for a new link has no result yet: that is
  // scanning too, never "Found 0 skills".
  const resultMatchesLink = scanResultKey === requestKey;
  const scanPending =
    Boolean(skillRef) &&
    (!resultMatchesLink || scanning || (scanMessage === null && candidates.length === 0));
  const scanStatus = !skillRef
    ? "This link does not point to a GitHub repository or skill folder."
    : scanPending
      ? "Scanning repository..."
      : (scanMessage ??
        (candidates.length === 1 ? "Found 1 skill" : `Found ${candidates.length} skills`));
  const status = resultMatchesLink
    ? importing
      ? "Importing skill..."
      : (importMessage ?? scanStatus)
    : scanStatus;
  // Same-name skills differ only by path, so name it the way the chooser does; switching between them then still announces.
  const selectedLabel = !selected
    ? ""
    : candidates.some(
          (candidate) => candidate.name === selected.name && candidate.path !== selected.path,
        )
      ? `${selected.name} (${selected.path})`
      : selected.name;
  const outboundWarning =
    resultMatchesLink && selected && sendsDataOut(selected.outbound)
      ? `${selectedLabel} may send data out. Check it before you use it.`
      : "";

  return (
    <>
      <p role="status" className="sr-only">
        {status}
      </p>
      <p role="status" className="sr-only">
        {outboundWarning}
      </p>
      {!skillRef || scanPending || scanMessage ? (
        <PlainState message={scanStatus} />
      ) : (
        <div className="flex flex-col gap-4">
          {candidates.length > 1 ? (
            <section className="rounded-2xl border border-border-button-default bg-background-primary-default p-5 shadow-sm">
              <h1 className="text-title-1-medium text-text-primary">Choose a skill</h1>
              <p className="mt-1 text-caption-1-regular text-text-secondary">
                {skillRef.linkedPath && skillRef.linkedPath.length > 1
                  ? "This folder contains several skills. Choose one to preview."
                  : "This repository contains several skills. Choose one to preview."}
              </p>
              <RadioGroup
                aria-label="Skill to use"
                value={selectedPath}
                isDisabled={importing}
                onChange={(value) => {
                  setSelectedPath(String(value));
                  setImportMessage(null);
                }}
                className="mt-4"
              >
                {candidates.map((candidate) => (
                  <Radio key={candidate.path} value={candidate.path} size="sm">
                    {candidate.name} ({candidate.path})
                  </Radio>
                ))}
              </RadioGroup>
              {!selected ? (
                <ButtonLink href="/skills" variant="secondary" size="small" className="mt-4">
                  Cancel
                </ButtonLink>
              ) : null}
              <ScanWarnings truncated={scanTruncated} hasSkipped={scanHasSkipped} />
            </section>
          ) : null}
          {selected ? (
            <SkillPreviewCard
              candidate={selected}
              importedFromDefaultBranch={skillRef.linkedPath !== null}
              importing={importing}
              error={importMessage}
              onUse={() => void useSkill()}
              titleAsHeading2={candidates.length > 1}
              scanTruncated={candidates.length === 1 && scanTruncated}
              scanHasSkipped={candidates.length === 1 && scanHasSkipped}
            />
          ) : null}
        </div>
      )}
    </>
  );
}

function PlainState({ message }: { message: string }) {
  return (
    <section className="rounded-2xl border border-border-button-default bg-background-primary-default p-5 shadow-sm">
      <p className="text-body-2-regular text-text-secondary">{message}</p>
      <ButtonLink href="/skills" variant="secondary" size="small" className="mt-4">
        Go to Skills
      </ButtonLink>
    </section>
  );
}

function ScanWarnings({ truncated, hasSkipped }: { truncated: boolean; hasSkipped: boolean }) {
  return (
    <>
      {truncated ? (
        <p className="mt-3 text-caption-1-regular text-text-secondary">
          The repository listing was truncated, so some skills may be missing.
        </p>
      ) : null}
      {hasSkipped ? (
        <p className="mt-3 text-caption-1-regular text-text-secondary">
          Some SKILL.md files were skipped for exceeding the size cap.
        </p>
      ) : null}
    </>
  );
}
