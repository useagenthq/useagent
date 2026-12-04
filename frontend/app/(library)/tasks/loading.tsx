import { Skeleton } from "@/components/base/skeleton/skeleton";

/** Holds the task-board header, controls, and three columns while tasks load. */
export default function TasksLoading() {
  return (
    <div
      className="mx-auto w-full max-w-[1100px] px-6 py-8 sm:px-10 sm:py-10"
      role="status"
    >
      <span className="sr-only">Loading tasks</span>
      <div className="flex items-start gap-2.5">
        <Skeleton className="mt-0.5 size-5 shrink-0 rounded-md" />
        <div className="flex flex-1 flex-col gap-0.5">
          <Skeleton className="h-6 w-20 rounded-lg" />
          <Skeleton className="h-4 w-96 max-w-full rounded-lg" />
        </div>
      </div>

      <div className="mt-8 flex flex-col gap-5">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <Skeleton className="h-9 w-72 max-w-full rounded-lg" />
          <Skeleton className="h-9 w-80 max-w-full rounded-lg" />
        </div>
        <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
          {Array.from({ length: 3 }, (_, column) => (
            <section
              key={column}
              className="flex min-h-48 flex-col gap-3 rounded-xl border border-border-button-default bg-background-secondary-default p-3"
              data-skeleton-column
            >
              <div className="flex items-center justify-between px-1">
                <Skeleton className="h-4 w-20 rounded-lg" />
                <Skeleton className="h-5 w-8 rounded-full" />
              </div>
              {Array.from({ length: 2 }, (_, row) => (
                <Skeleton
                  key={row}
                  className="h-20 rounded-lg bg-background-primary-default"
                  data-skeleton-row
                />
              ))}
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}
