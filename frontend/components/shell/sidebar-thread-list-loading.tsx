import { Skeleton } from "@/components/base/skeleton/skeleton";

/** Five real-height rows keep the thread rail steady during its first snapshot. */
export function SidebarThreadListLoading() {
  return (
    <div className="flex flex-col" role="status">
      <span className="sr-only">Loading sidebar threads</span>
      <div className="flex h-8 items-center px-2.5">
        <Skeleton className="h-4 w-16 rounded-lg" />
      </div>
      {Array.from({ length: 5 }, (_, index) => (
        <div
          key={index}
          className="flex h-8 items-center gap-2 rounded-2lg pr-2 pl-6"
          data-skeleton-row
        >
          <Skeleton className="size-4 shrink-0 rounded-md" />
          <Skeleton className="h-4 flex-1 rounded-lg" />
          <Skeleton className="h-4 w-10 shrink-0 rounded-lg" />
        </div>
      ))}
    </div>
  );
}
