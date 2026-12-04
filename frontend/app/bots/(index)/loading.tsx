import { Skeleton } from "@/components/base/skeleton/skeleton";

/**
 * Skeleton for /bots, rendered inside the persistent bots shell. The (index) route
 * group keeps it off /bots/[id], which has its own loading.tsx. It is also where a
 * link prefetch stops, so warming the bots link never runs the bot loader on the server.
 */
export default function BotsLoading() {
  return (
    <div className="flex h-full min-h-0" role="status">
      <span className="sr-only">Loading bots page</span>
      <aside className="flex w-full shrink-0 flex-col border-r border-border-button-default md:hidden">
        <div className="flex items-center justify-between px-5 pt-5 pb-3">
          <Skeleton className="h-8 w-20 rounded-lg" />
          <Skeleton className="size-8 rounded-full" />
        </div>
        <div className="flex flex-col gap-0.5 px-2 pb-3">
          {Array.from({ length: 5 }, (_, index) => (
            <BotRowSkeleton key={index} />
          ))}
        </div>
      </aside>

      <div className="hidden min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-6 px-6 md:flex">
        <Skeleton className="h-36 w-48 rounded-2xl" />
        <div className="flex w-full max-w-sm flex-col items-center gap-1.5">
          <Skeleton className="h-7 w-80 max-w-full rounded-lg" />
          <Skeleton className="h-5 w-full rounded-lg" />
        </div>
        <Skeleton className="h-10 w-28 rounded-lg" />
      </div>
    </div>
  );
}

function BotRowSkeleton() {
  return (
    <div className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5" data-skeleton-row>
      <Skeleton className="size-10 shrink-0 rounded-full" />
      <div className="min-w-0 flex-1">
        <div className="flex items-center justify-between gap-3">
          <Skeleton className="h-5 w-24 rounded-lg" />
          <Skeleton className="h-4 w-10 rounded-lg" />
        </div>
        <Skeleton className="mt-1 h-4 w-4/5 rounded-lg" />
      </div>
    </div>
  );
}
