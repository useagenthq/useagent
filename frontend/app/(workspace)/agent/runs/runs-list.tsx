'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { RiPulseLine, RiSearch2Line, RiWifiOffLine } from '@remixicon/react';
import type { SortDescriptor } from 'react-aria-components';
import {
  flexRender,
  getCoreRowModel,
  getPaginationRowModel,
  getSortedRowModel,
  useReactTable,
} from '@tanstack/react-table';
import type { ColumnDef, PaginationState, SortingState } from '@tanstack/react-table';

import { LoadingState } from '@/components/ai/loading-state';
import {
  Muted,
  SortChevron,
  StatusChip,
  type StatusChipColor,
} from '@/components/application/data-table/cells';
import { Chip } from '@/components/base/badges/chip';
import { Button } from '@/components/base/buttons/button';
import { runTitle } from '@/components/chat/types';
import { InputBase } from '@/components/base/input/input';
import { Pagination } from '@/components/base/pagination/pagination';
import {
  SegmentedControl,
  SegmentedControlItem,
} from '@/components/base/segmented-control/segmented-control';
import { Select, SelectItem } from '@/components/base/select/select';
import {
  Table,
  TableBody,
  TableCell,
  TableColumn,
  TableHeader,
  TableRow,
} from '@/components/base/table/table';
import { SubagentPeekButton } from '@/components/chat/subagent-pane';
import { StatusDot } from '@/components/shared/status-dot';
import { useOrgChanges } from '@/hooks/use-org-changes';
import { cx } from '@/utils/cx';
import { formatDuration, relativeTime } from '@/utils/format';
import {
  type Run,
  type RunTone,
  TONE_TO_DOT,
  fetchRuns,
  mergeRunPages,
  statusTone,
} from './runs-data';

const POLL_MS = 15_000;
const PER_PAGE = 10;

/** Map a run tone onto the shared StatusChip (the labeled Status column). */
const TONE_TO_CHIP: Record<RunTone, { color: StatusChipColor; label: string; pulse?: boolean }> = {
  live: { color: 'yellow', label: 'Live', pulse: true },
  success: { color: 'lime', label: 'Completed' },
  error: { color: 'rose', label: 'Failed' },
  idle: { color: 'soft', label: 'Queued' },
};

/** Toolbar tabs — client-side filter on run status tone ('all' = no filter). */
const FILTERS = [
  { value: 'all', label: 'All' },
  { value: 'live', label: 'Live' },
  { value: 'success', label: 'Completed' },
  { value: 'error', label: 'Failed' },
] as const;
type FilterValue = (typeof FILTERS)[number]['value'];

export function runTone(run: Run): RunTone {
  return run.latest_status === 'queued' ? 'live' : statusTone(run.latest_status);
}

export function matchesRunStatus(run: Run, filter: FilterValue): boolean {
  return filter === 'all' || runTone(run) === filter;
}

export function validEngineFilter(selected: string, engines: readonly string[]): string {
  return selected === 'all' || engines.includes(selected) ? selected : 'all';
}

/**
 * Active runs on the BoardUI data-table recipe: the react-aria `Table` primitive
 * driven by a @tanstack/react-table instance (shared cells live in
 * components/application/data-table/cells). TanStack owns started-at sorting +
 * pagination; the toolbar filters the FULL run set before it reaches the table,
 * so pagination always spans the filtered result. Rows navigate to the session.
 */
const COLUMNS: ColumnDef<Run>[] = [
  {
    id: 'run',
    enableSorting: false,
    header: 'Thread',
    cell: ({ row }) => {
      const run = row.original;
      return (
        <div className='flex max-w-[440px] items-center gap-3'>
          <StatusDot {...TONE_TO_DOT[runTone(run)]} />
          <div className='min-w-0'>
            <p className='truncate text-body-2-medium text-text-primary'>
              {runTitle(run.prompt)}
            </p>
            {run.summary && (
              <p className='mt-0.5 truncate text-caption-1-regular text-text-secondary'>
                {run.summary}
              </p>
            )}
          </div>
        </div>
      );
    },
  },
  {
    id: 'engine',
    enableSorting: false,
    header: 'Engine',
    cell: ({ row }) =>
      row.original.engine ? (
        <Chip variant='caption' color='soft'>
          {row.original.engine}
        </Chip>
      ) : (
        <Muted />
      ),
  },
  {
    id: 'repo',
    enableSorting: false,
    header: 'Repository',
    cell: ({ row }) =>
      row.original.repo ? (
        <span className='block max-w-[200px] truncate text-body-2-regular text-text-secondary'>
          {row.original.repo}
        </span>
      ) : (
        <Muted />
      ),
  },
  {
    id: 'status',
    enableSorting: false,
    header: 'Status',
    cell: ({ row }) => {
      const chip = TONE_TO_CHIP[runTone(row.original)];
      return <StatusChip color={chip.color} label={chip.label} pulse={chip.pulse} />;
    },
  },
  {
    id: 'started',
    // ISO 8601 strings sort lexically in chronological order, so the raw
    // created_at doubles as the numeric-equivalent sort key.
    accessorFn: (run) => run.created_at,
    header: 'Started',
    cell: ({ row }) => (
      <span className='block whitespace-nowrap text-right text-body-2-regular text-text-tertiary'>
        {relativeTime(row.original.created_at)}
      </span>
    ),
  },
  {
    id: 'duration',
    enableSorting: false,
    header: 'Duration',
    cell: ({ row }) => (
      <span className='block text-right text-body-2-regular tabular-nums text-text-secondary'>
        {formatDuration(row.original.duration_ms)}
      </span>
    ),
  },
  {
    id: 'actions',
    enableSorting: false,
    header: () => <span className='sr-only'>Actions</span>,
    cell: ({ row }) => (
      // Swallow presses so the peek button never triggers row navigation.
      <div
        className='flex justify-end'
        role='presentation'
        onClick={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <SubagentPeekButton runId={row.original.id} />
      </div>
    ),
  },
];

const COL_WIDTHS: Record<string, string> = {
  engine: 'w-[120px]',
  repo: 'w-[200px]',
  status: 'w-[132px]',
  started: 'w-[112px]',
  duration: 'w-[104px]',
  actions: 'w-[76px]',
};

function EmptyState() {
  return (
    <div className='mt-6 flex flex-col items-center justify-center rounded-2xl border border-dashed border-border-button-default px-6 py-16 text-center'>
      <RiPulseLine className='size-6 text-foreground-icon-tertiary' aria-hidden />
      <p className='mt-3 text-body-2-medium text-text-primary'>No active threads yet</p>
      <p className='mt-1 max-w-xs text-body-2-regular text-text-secondary'>
        New threads will appear here as they start.
      </p>
    </div>
  );
}

function ErrorState({ onRetry, retrying }: { onRetry: () => void; retrying: boolean }) {
  return (
    <div className='mt-6 flex flex-col items-center justify-center rounded-2xl border border-dashed border-border-button-default px-6 py-16 text-center'>
      <RiWifiOffLine className='size-6 text-foreground-icon-tertiary' aria-hidden />
      <p className='mt-3 text-body-2-medium text-text-primary'>
        Couldn&apos;t load threads
      </p>
      <p className='mt-1 max-w-sm text-body-2-regular text-text-secondary'>
        Check your connection and try again.
      </p>
      <Button
        variant='secondary'
        size='small'
        className='mt-4'
        disabled={retrying}
        onClick={onRetry}
      >
        {retrying ? 'Trying again' : 'Try again'}
      </Button>
    </div>
  );
}

export function RunsList({
  initialRuns,
  initialNextCursor = null,
  initialError,
}: {
  initialRuns: Run[];
  initialNextCursor?: string | null;
  initialError: boolean;
}) {
  const router = useRouter();
  // The newest page is refreshed live; older pages are added on request and
  // kept, with the cursor that follows the last one.
  const [newest, setNewest] = React.useState<Run[]>(initialRuns);
  const [newestCursor, setNewestCursor] = React.useState(initialNextCursor);
  const [older, setOlder] = React.useState<{ runs: Run[]; cursor: string | null } | null>(null);
  const [loadingOlder, setLoadingOlder] = React.useState(false);
  const [olderFailed, setOlderFailed] = React.useState(false);
  const olderRequest = React.useRef<AbortController | null>(null);
  const retryRequest = React.useRef<AbortController | null>(null);
  const [retrying, setRetrying] = React.useState(false);
  const olderLoaded = React.useRef(false);
  const [errored, setErrored] = React.useState(initialError);
  const [filter, setFilter] = React.useState<FilterValue>('all');
  const [engineFilter, setEngineFilter] = React.useState('all');
  const [query, setQuery] = React.useState('');
  // Show the pixel-matrix loader only when SSR handed us nothing to render and
  // the first client poll is still in flight.
  const [loading, setLoading] = React.useState(
    initialRuns.length === 0 && !initialError,
  );
  const [sorting, setSorting] = React.useState<SortingState>([{ id: 'started', desc: true }]);
  const [pagination, setPagination] = React.useState<PaginationState>({
    pageIndex: 0,
    pageSize: PER_PAGE,
  });

  const load = React.useCallback(async (signal?: AbortSignal) => {
      try {
        const page = await fetchRuns({ signal });
        // Once older pages are loaded their cursor starts after the original
        // newest page, so a row pushed out of the top page by newer threads
        // must stay in the list or it would sit in neither.
        setNewest((prev) => (olderLoaded.current ? mergeRunPages(page.runs, prev) : page.runs));
        setNewestCursor(page.nextCursor);
        setErrored(false);
      } catch {
        if (signal?.aborted) return;
        setErrored(true);
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
  }, []);

  useOrgChanges((change) => {
    if (change.type === 'run') void load();
  });

  React.useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    const id = setInterval(() => void load(controller.signal), POLL_MS);
    return () => {
      controller.abort();
      clearInterval(id);
    };
  }, [load]);

  React.useEffect(
    () => () => {
      olderRequest.current?.abort();
      retryRequest.current?.abort();
    },
    [],
  );

  const runs = React.useMemo(
    () => mergeRunPages(newest, older?.runs ?? []),
    [newest, older],
  );
  const nextCursor = older ? older.cursor : newestCursor;

  const loadOlder = async () => {
    if (!nextCursor || olderRequest.current) return;
    const controller = new AbortController();
    olderRequest.current = controller;
    setLoadingOlder(true);
    setOlderFailed(false);
    // Set before the request so a refresh that lands while it is in flight
    // already keeps the rows the older page will start after.
    olderLoaded.current = true;
    try {
      const page = await fetchRuns({ cursor: nextCursor, signal: controller.signal });
      setOlder((current) => ({
        runs: [...(current?.runs ?? []), ...page.runs],
        cursor: page.nextCursor,
      }));
    } catch {
      if (!controller.signal.aborted) setOlderFailed(true);
    } finally {
      if (!controller.signal.aborted) {
        olderRequest.current = null;
        setLoadingOlder(false);
      }
    }
  };

  const retryNewest = async () => {
    if (retryRequest.current) return;
    const controller = new AbortController();
    retryRequest.current = controller;
    setRetrying(true);
    try {
      await load(controller.signal);
    } finally {
      if (retryRequest.current === controller) retryRequest.current = null;
      if (!controller.signal.aborted) setRetrying(false);
    }
  };

  let olderLabel = 'Show older threads';
  if (loadingOlder) olderLabel = 'Loading older threads';
  else if (olderFailed) olderLabel = 'Try again';

  // Keep the last good list on transient failures; only surface the error
  // panel when a poll failed and we have nothing to show.
  const showError = errored && runs.length === 0;
  const showLoading = !showError && loading && runs.length === 0;
  const showEmpty = !showError && !showLoading && runs.length === 0;

  // Engine filter options come from the data itself, so the select never
  // advertises an engine the org has no runs for.
  const engines = React.useMemo(
    () => [...new Set(runs.map((run) => run.engine))].toSorted(),
    [runs],
  );

  React.useEffect(() => {
    const next = validEngineFilter(engineFilter, engines);
    if (next === engineFilter) return;
    setEngineFilter(next);
    setPagination((current) => ({ ...current, pageIndex: 0 }));
  }, [engineFilter, engines]);

  const q = query.trim().toLowerCase();
  const filtered = React.useMemo(
    () =>
      runs.filter((run) => {
        if (!matchesRunStatus(run, filter)) return false;
        if (engineFilter !== 'all' && run.engine !== engineFilter) return false;
        if (!q) return true;
        return (
          (run.prompt || '').toLowerCase().includes(q) ||
          (run.summary || '').toLowerCase().includes(q)
        );
      }),
    [runs, filter, engineFilter, q],
  );

  const table = useReactTable({
    data: filtered,
    columns: COLUMNS,
    getRowId: (run) => run.id,
    state: { sorting, pagination },
    onSortingChange: setSorting,
    onPaginationChange: setPagination,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getPaginationRowModel: getPaginationRowModel(),
  });

  const headers = table.getHeaderGroups()[0].headers;
  const rows = table.getRowModel().rows;
  const totalPages = table.getPageCount();
  const activeSort = sorting[0] ?? { id: 'started', desc: true };
  const sortDescriptor: SortDescriptor = {
    column: activeSort.id,
    direction: activeSort.desc ? 'descending' : 'ascending',
  };

  // Filtering / searching changes the row set, so jump back to the first page.
  const resetPage = () => table.setPageIndex(0);

  return (
    <div className='animate-ai-fade-up p-6 lg:p-8'>
      <div className='flex items-center justify-between'>
        <div>
          <p className='text-mono-label text-text-tertiary'>Agent</p>
          <h1 className='mt-1 text-display-4-medium text-text-primary'>All threads</h1>
        </div>
        {runs.length > 0 && (
          <div className='flex items-center gap-2 text-caption-1-regular text-text-tertiary'>
            <span className='size-1.5 rounded-full bg-accent-500' aria-hidden />
            {runs.length} {runs.length === 1 ? 'thread' : 'threads'} · live
          </div>
        )}
      </div>

      {showError && <ErrorState onRetry={() => void retryNewest()} retrying={retrying} />}
      {showLoading && (
        <div className='flex justify-center py-16'>
          <LoadingState label='Loading threads' />
        </div>
      )}
      {showEmpty && <EmptyState />}

      {!showError && !showLoading && !showEmpty && (
        <section
          className={cx(
            'mt-6 flex w-full flex-col rounded-2xl border border-border-table pt-2',
            totalPages > 1 || nextCursor ? 'pb-3' : 'pb-0',
          )}
        >
          {/* Toolbar inside the card (data-table block recipe): result count on
              the left; status tabs, engine select, and the pill search right. */}
          <div className='flex w-full flex-col items-start gap-3 px-3 py-1 lg:flex-row lg:items-center lg:justify-between'>
            <div className='flex flex-col justify-center'>
              <p className='whitespace-nowrap text-body-2-regular text-text-tertiary'>Loaded results</p>
              <p className='whitespace-nowrap text-body-2-medium text-text-primary'>
                {filtered.length.toLocaleString()} of {runs.length.toLocaleString()} threads
              </p>
            </div>
            <div className='-mx-3 flex w-[calc(100%+1.5rem)] items-center gap-2.5 overflow-x-auto px-3 lg:mx-0 lg:w-auto lg:flex-wrap lg:justify-end lg:overflow-visible lg:px-0'>
              <SegmentedControl
                aria-label='Filter threads by status'
                selectedKeys={[filter]}
                onSelectionChange={(keys) => {
                  const next = [...(keys as Set<string>)][0];
                  if (next) {
                    setFilter(next as FilterValue);
                    resetPage();
                  }
                }}
                className='shrink-0'
              >
                {FILTERS.map((f) => (
                  <SegmentedControlItem key={f.value} id={f.value}>
                    {f.label}
                  </SegmentedControlItem>
                ))}
              </SegmentedControl>

              {engines.length > 1 && (
                <Select
                  aria-label='Filter by engine'
                  className='shrink-0'
                  popoverClassName='min-w-40'
                  selectedKey={engineFilter}
                  onSelectionChange={(k) => {
                    setEngineFilter(String(k));
                    resetPage();
                  }}
                >
                  <SelectItem id='all' textValue='All engines'>
                    All engines
                  </SelectItem>
                  {engines.map((engine) => (
                    <SelectItem key={engine} id={engine} textValue={engine}>
                      {engine}
                    </SelectItem>
                  ))}
                </Select>
              )}

              <InputBase
                aria-label='Search loaded threads'
                placeholder='Search loaded threads'
                leadingIcon={RiSearch2Line}
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  resetPage();
                }}
                fieldClassName='min-w-[153px] flex-1 rounded-full bg-background-secondary-default lg:w-[200px] lg:min-w-0 lg:flex-none'
                className='text-body-2-regular'
              />
            </div>
          </div>

          <div className='mt-2'>
            <Table
              aria-label='All threads'
              className='min-w-[900px]'
              sortDescriptor={sortDescriptor}
              onSortChange={(descriptor) => {
                setSorting([
                  {
                    id: String(descriptor.column),
                    desc: descriptor.direction === 'descending',
                  },
                ]);
              }}
              onRowAction={(key) => router.push(`/session/${String(key)}`)}
            >
              <TableHeader>
                {headers.map((header) => {
                  const id = header.column.id;
                  const label = flexRender(header.column.columnDef.header, header.getContext());
                  return (
                    <TableColumn
                      key={header.id}
                      id={header.id}
                      isRowHeader={id === 'run'}
                      allowsSorting={header.column.getCanSort()}
                      className={COL_WIDTHS[id]}
                    >
                      {header.column.getCanSort() ? (
                        <span className='flex w-full items-center justify-end gap-0.5'>
                          {label}
                          <SortChevron dir={header.column.getIsSorted()} />
                        </span>
                      ) : id === 'duration' ? (
                        <span className='block text-right'>{label}</span>
                      ) : (
                        label
                      )}
                    </TableColumn>
                  );
                })}
              </TableHeader>
              <TableBody
                renderEmptyState={() => (
                  <div className='flex h-40 items-center justify-center text-body-2-regular text-text-tertiary'>
                    No threads match this filter.
                  </div>
                )}
              >
                {rows.map((row) => (
                  <TableRow
                    key={row.id}
                    id={row.id}
                    className='cursor-pointer hover:bg-background-primary-hover'
                  >
                    {row.getVisibleCells().map((cell) => (
                      <TableCell key={cell.id} className={COL_WIDTHS[cell.column.id]}>
                        {flexRender(cell.column.columnDef.cell, cell.getContext())}
                      </TableCell>
                    ))}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>

          {totalPages > 1 && (
            <div className='px-3 pt-3'>
              <Pagination
                page={pagination.pageIndex + 1}
                totalPages={totalPages}
                onChange={(p) => table.setPageIndex(p - 1)}
              />
            </div>
          )}

          {nextCursor && (
            <div className='flex items-center justify-center gap-2 px-3 pt-3'>
              {olderFailed && (
                <p role='alert' className='text-caption-1-regular text-text-tertiary'>
                  Couldn&apos;t load older threads.
                </p>
              )}
              <Button
                variant='secondary'
                size='small'
                disabled={loadingOlder}
                onClick={() => void loadOlder()}
              >
                {olderLabel}
              </Button>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
