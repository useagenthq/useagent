import { cx } from "@/utils/cx";

/**
 * A quiet content-shaped placeholder. The fill is a faint wash of the text colour, so the shape
 * shows on the page, on cards and on panels in every theme. Motion stops when reduced motion is
 * requested.
 */
export function Skeleton({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      {...props}
      aria-hidden="true"
      className={cx("rounded-md bg-text-primary/10 motion-safe:animate-pulse", className)}
    />
  );
}
