import { Skeleton } from "@/components/base/skeleton/skeleton";

/** Holds the new-thread layout in place while skills and recent runs load. */
export default function NewTaskLoading() {
  return (
    <div
      className="flex min-h-full flex-col items-center px-4 sm:px-6"
      role="status"
    >
      <span className="sr-only">Loading new thread</span>
      <div className="w-full max-w-3xl py-10 sm:py-14">
        <div className="flex flex-col items-center gap-3 text-center">
          <Skeleton className="h-4 w-20 rounded-lg" />
          <Skeleton className="h-8 w-72 max-w-full rounded-lg" />
        </div>

        <div className="mt-8">
          <Skeleton className="h-48 w-full rounded-20" data-skeleton-composer />
        </div>

        <section className="mt-8">
          <Skeleton className="mx-1 h-4 w-24 rounded-lg" />
          <div className="mt-2 flex flex-col gap-1">
            {Array.from({ length: 3 }, (_, index) => (
              <div
                key={index}
                className="flex h-10 items-center gap-2.5 rounded-xl border border-border-button-default bg-background-primary-default px-3"
                data-skeleton-row
              >
                <Skeleton className="size-2 shrink-0 rounded-full" />
                <Skeleton className="h-4 flex-1 rounded-lg" />
                <Skeleton className="h-4 w-12 shrink-0 rounded-lg" />
              </div>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
}
