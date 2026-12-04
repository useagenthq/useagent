import { Skeleton } from "@/components/base/skeleton/skeleton";
import { cx } from "@/utils/cx";

/**
 * Row-shaped loading content for Settings sections that fill after hydration. The label stays
 * as screen-reader text; it is no live region, so the cards loading together are not announced
 * one after another.
 */
export function SettingsRowsLoading({
  label,
  rows,
  columns = false,
  avatars = false,
}: {
  label: string;
  rows: number;
  columns?: boolean;
  avatars?: boolean;
}) {
  return (
    <div
      className={cx(
        "divide-y divide-separator-border",
        columns && "grid grid-cols-1 divide-y-0 sm:grid-cols-2 sm:gap-x-10",
      )}
    >
      <span className="sr-only">{label}</span>
      {Array.from({ length: rows }, (_, index) => (
        <div key={index} className="flex h-14 items-center gap-3 py-2.5" data-skeleton-row>
          {avatars ? <Skeleton className="size-10 shrink-0 rounded-full" /> : null}
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <Skeleton className="h-4 w-2/5 rounded-lg" />
            <Skeleton className="h-4 w-3/5 rounded-lg" />
          </div>
          <Skeleton className="h-7 w-16 shrink-0 rounded-full" />
        </div>
      ))}
    </div>
  );
}
