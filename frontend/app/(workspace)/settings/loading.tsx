import { Skeleton } from "@/components/base/skeleton/skeleton";

/** Holds the Settings rail and card stack while the route is prepared. */
export default function SettingsLoading() {
  return (
    <div className="w-full min-w-0 px-6 py-8 lg:px-10" role="status">
      <span className="sr-only">Loading settings</span>
      <Skeleton className="h-9 w-36 rounded-lg" />
      <div className="mt-6 flex gap-1 lg:hidden">
        {Array.from({ length: 4 }, (_, index) => (
          <Skeleton key={index} className="h-8 w-24 rounded-lg" />
        ))}
      </div>
      <div className="mt-8 flex gap-8">
        <aside className="hidden w-40 shrink-0 lg:block">
          <div className="flex flex-col gap-2">
            {Array.from({ length: 8 }, (_, index) => (
              <Skeleton key={index} className="h-8 w-full rounded-lg" />
            ))}
          </div>
        </aside>
        <div className="flex min-w-0 flex-1 flex-col gap-8">
          {Array.from({ length: 8 }, (_, section) => (
            <section
              key={section}
              className="rounded-2xl border border-border-button-default bg-background-primary-default p-5 shadow-sm"
              data-skeleton-section
            >
              <Skeleton className="h-5 w-28 rounded-lg" />
              <Skeleton className="mt-1 h-4 w-64 max-w-full rounded-lg" />
              <div className="mt-4 flex flex-col gap-2">
                {Array.from({ length: 3 }, (_, row) => (
                  <Skeleton key={row} className="h-14 w-full rounded-xl" data-skeleton-row />
                ))}
              </div>
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}
