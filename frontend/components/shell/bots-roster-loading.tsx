import { Skeleton } from "@/components/base/skeleton/skeleton";

/** Roster-width placeholder so the shell lays out before the roster streams in. */
export function BotsRosterLoading() {
  return (
    <div
      className="hidden w-80 shrink-0 flex-col border-e border-border-button-white md:flex"
      role="status"
    >
      <span className="sr-only">Loading bots</span>
      <div className="flex h-14 items-center justify-between border-b border-border-button-white px-4">
        <Skeleton className="h-4 w-20 rounded-lg" />
        <Skeleton className="size-8 rounded-full" />
      </div>
      <div className="flex flex-col gap-1 p-2">
        {Array.from({ length: 5 }, (_, index) => (
          <div
            key={index}
            className="flex items-start gap-3 rounded-2lg px-2.5 py-2"
            data-skeleton-row
          >
            <Skeleton className="size-9 shrink-0 rounded-full" />
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <Skeleton className="h-4 w-3/5 rounded-lg" />
              <Skeleton className="h-4 w-4/5 rounded-lg" />
              <Skeleton className="h-4 w-2/5 rounded-lg" />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
