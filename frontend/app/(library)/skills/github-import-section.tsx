"use client";

import { RiGithubLine } from "@remixicon/react";
import { useEffect, useId, useMemo, useRef, useState } from "react";

import { type PickerGroup, SearchablePicker } from "@/app/(workspace)/agent/new/searchable-picker";
import { Chip, type ChipProps } from "@/components/base/badges/chip";
import { Button } from "@/components/base/buttons/button";
import { Checkbox } from "@/components/base/checkbox/checkbox";
import { Input } from "@/components/base/input/input";
import { backendFetch } from "@/lib/backend-fetch";
import { cx } from "@/utils/cx";
import { parsePublicRepoRef } from "./public-repo-ref";
import {
  scanSkillImports,
  importSkillPaths,
  SkillImportRequestError,
  skillScanErrorMessage,
  type SkillImportOutbound,
  type SkillImportOutcome,
  type SkillScanResult,
} from "./skills-api";

/**
 * "Import from GitHub" - the browse half of the page, wired to the real
 * backend flow (GET /api/skills/import/scan + POST /api/skills/import): pick
 * one of the org's repos, scan it for SKILL.md files, select and import. The
 * same source-keyed upsert powers per-skill resync, so re-importing an
 * already-imported path is safe (unchanged content is a no-op). Everything
 * rendered is real backend data - no marketplace, no invented install counts.
 */

interface RepoRef {
  full_name: string;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

const OUTBOUND_HOST_LIMIT = 3;

/** A webhook, network call, or truncated scan may send data out. */
function sendsDataOut(outbound: SkillImportOutbound | undefined): boolean {
  return (
    outbound?.truncated === true ||
    outbound?.lines.some((line) => line.kind === "webhook" || line.kind === "command") === true
  );
}

function formatOutboundCount(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function formatOutbound(outbound: SkillImportOutbound | undefined): string | null {
  if (!outbound || outbound.lines.length === 0) return null;

  const counts = { webhook: 0, command: 0, url: 0 };
  for (const line of outbound.lines) {
    if (line.kind === "webhook" || line.kind === "command" || line.kind === "url") {
      counts[line.kind] += 1;
    }
  }

  const findings = [
    counts.webhook > 0
      ? formatOutboundCount(counts.webhook, "webhook", "webhooks")
      : null,
    counts.command > 0
      ? formatOutboundCount(counts.command, "network call", "network calls")
      : null,
    counts.url > 0 ? formatOutboundCount(counts.url, "link", "links") : null,
  ]
    .filter((finding): finding is string => finding !== null)
    .map((finding) => (outbound.truncated ? `at least ${finding}` : finding));
  if (findings.length === 0) return null;

  const orderedHosts: string[] = [];
  const seenHosts = new Set<string>();
  for (const host of [
    ...outbound.lines
      .filter((line) => line.kind === "webhook" || line.kind === "command")
      .map((line) => line.host),
    ...outbound.hosts,
  ]) {
    if (host !== null && !seenHosts.has(host)) {
      seenHosts.add(host);
      orderedHosts.push(host);
    }
  }
  const shownHosts = orderedHosts.slice(0, OUTBOUND_HOST_LIMIT);
  const hiddenHostCount = orderedHosts.length - shownHosts.length;
  const hosts =
    shownHosts.length > 0
      ? ` Hosts: ${shownHosts.join(", ")}${hiddenHostCount > 0 ? `, and ${outbound.truncated ? "at least " : ""}${hiddenHostCount} more` : ""}.`
      : "";

  return `Outbound: ${findings.join(", ")}.${hosts}`;
}

const OUTCOME_CHIP: Record<
  SkillImportOutcome["action"],
  { label: string; color: NonNullable<ChipProps["color"]> }
> = {
  created: { label: "Imported", color: "lime" },
  updated: { label: "Updated", color: "cyan" },
  unchanged: { label: "Unchanged", color: "soft" },
  protected: { label: "Protected", color: "yellow" },
  skipped: { label: "Skipped", color: "rose" },
};

export function GithubImportSection({
  onImported,
}: {
  /** The import wrote real skills - refetch the library above. */
  onImported: () => void | Promise<void>;
}) {
  // null = still loading; [] = none available (GitHub unconfigured or empty).
  const [repos, setRepos] = useState<RepoRef[] | null>(null);
  const [repo, setRepo] = useState("");
  const [pickerRepo, setPickerRepo] = useState("");
  const [publicRepoInput, setPublicRepoInput] = useState("");
  const [scanning, setScanning] = useState(false);
  const [scan, setScan] = useState<SkillScanResult | null>(null);
  const [scanErrorStatus, setScanErrorStatus] = useState<number | null>(null);
  const [scanErrorMessage, setScanErrorMessage] = useState("");
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [importing, setImporting] = useState(false);
  const [activeImportRepo, setActiveImportRepo] = useState<string | null>(null);
  const [importErrorStatus, setImportErrorStatus] = useState<number | null>(null);
  const [importErrorMessage, setImportErrorMessage] = useState("");
  const [outcomes, setOutcomes] = useState<Record<string, SkillImportOutcome>>({});
  const selectedOutboundWarningId = useId();
  const outboundCaptionIdPrefix = useId();
  const currentRepo = useRef("");
  const repoGeneration = useRef(0);
  const scanGeneration = useRef(0);
  const importGeneration = useRef(0);
  const importInFlight = useRef(false);

  // The org's real repos (GET /api/repos - the GitHub credential stays
  // server-side). Empty when unconfigured, so the section states that honestly.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await backendFetch("/api/repos");
        if (!res.ok) {
          if (!cancelled) setRepos([]);
          return;
        }
        const data = (await res.json()) as { repos?: { full_name?: string }[] };
        if (cancelled) return;
        setRepos(
          (data.repos ?? [])
            .filter((r): r is { full_name: string } => typeof r.full_name === "string")
            .map((r) => ({ full_name: r.full_name })),
        );
      } catch {
        if (!cancelled) setRepos([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const repoGroups: PickerGroup[] = useMemo(
    () => [
      {
        options: (repos ?? []).map((r) => ({
          value: r.full_name,
          label: r.full_name,
          icon: RiGithubLine,
        })),
      },
    ],
    [repos],
  );

  const selectedOutboundCount = useMemo(
    () =>
      scan?.candidates.filter(
        (candidate) => selected.has(candidate.path) && sendsDataOut(candidate.outbound),
      ).length ?? 0,
    [scan, selected],
  );
  const selectedOutboundWarning =
    selectedOutboundCount > 0
      ? `${selectedOutboundCount} selected ${selectedOutboundCount === 1 ? "skill" : "skills"} may send data out. Check ${selectedOutboundCount === 1 ? "it" : "them"} before importing.`
      : "";

  const selectRepo = (next: string) => {
    repoGeneration.current += 1;
    scanGeneration.current += 1;
    importGeneration.current += 1;
    currentRepo.current = next;
    setRepo(next);
    setScanning(false);
    setScan(null);
    setScanErrorStatus(null);
    setScanErrorMessage("");
    setSelected(new Set());
    setOutcomes({});
    setImportErrorStatus(null);
    setImportErrorMessage("");
  };

  const onPickRepo = (next: string) => {
    setPickerRepo(next);
    setPublicRepoInput("");
    selectRepo(next);
  };

  const onPublicRepoInput = (next: string) => {
    setPublicRepoInput(next);
    setPickerRepo("");
    const nextRepo = parsePublicRepoRef(next) ?? "";
    if (nextRepo !== currentRepo.current) selectRepo(nextRepo);
  };

  const publicRepoInvalid = publicRepoInput.length > 0 && !parsePublicRepoRef(publicRepoInput);

  const onScan = async () => {
    if (!repo) return;
    const scannedRepo = repo;
    const generation = ++scanGeneration.current;
    importGeneration.current += 1;
    setScanning(true);
    setScanErrorStatus(null);
    setScanErrorMessage("");
    setScan(null);
    setOutcomes({});
    setImportErrorStatus(null);
    setImportErrorMessage("");
    try {
      const result = await scanSkillImports(scannedRepo);
      if (scanGeneration.current !== generation || currentRepo.current !== scannedRepo) return;
      setScan(result);
      // Pre-select what is new; already-imported paths stay opt-in (re-import
      // is a resync and unchanged content is a no-op).
      setSelected(
        new Set(result.candidates.filter((c) => !c.alreadyImported).map((c) => c.path)),
      );
    } catch (error) {
      if (scanGeneration.current !== generation || currentRepo.current !== scannedRepo) return;
      setScanErrorStatus(error instanceof SkillImportRequestError ? error.status : 0);
      setScanErrorMessage(
        error instanceof SkillImportRequestError ? (error.responseMessage ?? "") : "",
      );
    } finally {
      if (scanGeneration.current === generation && currentRepo.current === scannedRepo) {
        setScanning(false);
      }
    }
  };

  const toggle = (path: string, next: boolean) => {
    setSelected((prev) => {
      const set = new Set(prev);
      if (next) set.add(path);
      else set.delete(path);
      return set;
    });
  };

  const onImport = async () => {
    if (!scan || selected.size === 0 || importInFlight.current) return;
    const importingRepo = repo;
    const importingRepoGeneration = repoGeneration.current;
    const generation = ++importGeneration.current;
    importInFlight.current = true;
    setImporting(true);
    setActiveImportRepo(importingRepo);
    setImportErrorStatus(null);
    setImportErrorMessage("");
    try {
      const { results } = await importSkillPaths(scan.repo, [...selected]);
      if (importGeneration.current === generation && currentRepo.current === importingRepo) {
        const byPath: Record<string, SkillImportOutcome> = {};
        for (const outcome of results) byPath[outcome.path] = outcome;
        setOutcomes(byPath);
        // Reflect the new reality in the scan list without a rescan.
        setScan((prev) =>
          prev
            ? {
                ...prev,
                candidates: prev.candidates.map((c) =>
                  byPath[c.path] && byPath[c.path].action !== "skipped"
                    ? { ...c, alreadyImported: true }
                    : c,
                ),
              }
            : prev,
        );
        setSelected(new Set());
      }
      if (results.some((r) => r.action === "created" || r.action === "updated")) {
        await onImported();
      }
    } catch (error) {
      if (
        repoGeneration.current !== importingRepoGeneration ||
        currentRepo.current !== importingRepo
      ) {
        return;
      }
      setImportErrorStatus(error instanceof SkillImportRequestError ? error.status : 0);
      setImportErrorMessage(
        error instanceof SkillImportRequestError ? (error.responseMessage ?? "") : "",
      );
    } finally {
      importInFlight.current = false;
      setImporting(false);
      setActiveImportRepo(null);
    }
  };

  return (
    <section className="mt-12">
      <h2 className="text-body-medium text-text-primary">Import from GitHub</h2>
      <p className="mt-1 text-caption-1-regular text-text-tertiary">
        Scan one of your repositories, or a public one, for .claude/skills SKILL.md
        files and import them as org skills. Re-importing an existing skill resyncs it.
      </p>

      <div className="mt-4 flex flex-wrap items-end gap-2">
        <SearchablePicker
          ariaLabel="Repository to scan"
          triggerLabel="Choose a repository"
          searchPlaceholder="Search repositories..."
          groups={repoGroups}
          value={pickerRepo}
          onChange={onPickRepo}
          triggerClassName="rounded-2lg border border-border-button-default bg-background-primary-default px-2.5 py-1.5 shadow-xs"
        />
        <Input
          className="w-80"
          size="small"
          label="Or paste a public repository"
          placeholder="owner/name or https://github.com/owner/name"
          value={publicRepoInput}
          isInvalid={publicRepoInvalid}
          hint={publicRepoInvalid ? "Enter owner/name or a github.com link." : undefined}
          onChange={onPublicRepoInput}
        />
        <Button
          variant="secondary"
          size="small"
          disabled={!repo || scanning}
          onClick={onScan}
        >
          {scanning ? "Scanning..." : "Scan repository"}
        </Button>
      </div>

      {repos !== null && repos.length === 0 && (
        <p className="mt-3 text-caption-1-regular text-text-tertiary">
          No repositories are available to this organization.
        </p>
      )}

      {scanErrorStatus !== null && (
        <p className="mt-3 text-caption-1-regular text-text-error-primary">
          {scanErrorStatus === 403 && publicRepoInput.length === 0
            ? `Could not scan ${repo}. Try again in a moment.`
            : skillScanErrorMessage(repo, scanErrorStatus, scanErrorMessage)}
        </p>
      )}

      {scan && scan.candidates.length === 0 && (
        <p className="mt-3 text-caption-1-regular text-text-tertiary">
          No SKILL.md files found in {scan.repo}.
        </p>
      )}

      {scan && scan.candidates.length > 0 && (
        <div className="mt-4">
          <ul className="divide-y divide-separator-border overflow-hidden rounded-2xl border border-border-button-default bg-background-primary-default shadow-xs">
            {scan.candidates.map((candidate, index) => {
              const outcome = outcomes[candidate.path];
              const outbound = formatOutbound(candidate.outbound);
              const outboundCaptionId = outbound
                ? `${outboundCaptionIdPrefix}-${index}`
                : undefined;
              const describedBy = [
                outboundCaptionId,
                selected.has(candidate.path) && sendsDataOut(candidate.outbound)
                  ? selectedOutboundWarningId
                  : undefined,
              ]
                .filter((id): id is string => id !== undefined)
                .join(" ");
              return (
                <li key={candidate.path} className="flex items-center gap-3 px-4 py-3">
                  <Checkbox
                    aria-label={`Import ${candidate.name}`}
                    aria-describedby={describedBy || undefined}
                    isSelected={selected.has(candidate.path)}
                    isDisabled={importing}
                    onChange={(next) => toggle(candidate.path, next)}
                  />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-body-medium text-text-primary">
                      {candidate.name}
                    </p>
                    <p className="mt-0.5 truncate text-caption-1-regular text-text-tertiary">
                      {candidate.path} · {formatBytes(candidate.sizeBytes)}
                    </p>
                    {outbound && (
                      <p
                        id={outboundCaptionId}
                        className={cx(
                          "mt-0.5 break-words text-caption-1-regular",
                          sendsDataOut(candidate.outbound)
                            ? "text-status-yellow-text"
                            : "text-text-tertiary",
                        )}
                      >
                        {outbound}
                      </p>
                    )}
                  </div>
                  {outcome ? (
                    <Chip variant="caption" color={OUTCOME_CHIP[outcome.action].color}>
                      {outcome.action === "skipped" && outcome.reason === "too_large"
                        ? "Too large"
                        : outcome.action === "skipped" && outcome.reason === "not_found"
                          ? "Not found"
                          : OUTCOME_CHIP[outcome.action].label}
                    </Chip>
                  ) : candidate.alreadyImported ? (
                    <Chip variant="caption" color="soft">
                      Imported
                    </Chip>
                  ) : null}
                </li>
              );
            })}
          </ul>

          {(scan.skipped.length > 0 || scan.truncated) && (
            <p className="mt-2 text-caption-1-regular text-text-tertiary">
              {scan.skipped.length > 0 &&
                `${scan.skipped.length} ${scan.skipped.length === 1 ? "file" : "files"} skipped for exceeding the size cap.`}
              {scan.skipped.length > 0 && scan.truncated ? " " : ""}
              {scan.truncated && "The repository listing was truncated; this list may be incomplete."}
            </p>
          )}
        </div>
      )}

      <p
        id={selectedOutboundWarningId}
        role="status"
        className={
          selectedOutboundWarning
            ? "mt-2 text-caption-1-regular text-status-yellow-text"
            : undefined
        }
      >
        {selectedOutboundWarning}
      </p>

      {scan && scan.candidates.length > 0 && (
        <div className="mt-3 flex items-center gap-3">
          <Button
            aria-describedby={selectedOutboundWarning ? selectedOutboundWarningId : undefined}
            variant="primary"
            size="small"
            disabled={selected.size === 0 || importing}
            onClick={onImport}
          >
            {importing && activeImportRepo === repo
              ? "Importing..."
              : `Import selected${selected.size > 0 ? ` (${selected.size})` : ""}`}
          </Button>
          {importErrorStatus !== null && (
            <p className="text-caption-1-regular text-text-error-primary">
              {importErrorStatus === 429
                ? importErrorMessage || "GitHub rate limit was reached. Try again later."
                : importErrorStatus === 413
                  ? importErrorMessage ||
                    "Too much to import at once. Select fewer skills and try again."
                  : "Could not import the selected skills. Try again in a moment."}
            </p>
          )}
        </div>
      )}
    </section>
  );
}
