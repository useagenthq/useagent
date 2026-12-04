import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { Skeleton } from "./skeleton";

test("uses a faint text-colour fill, stays still for reduced motion, and stays out of the accessibility tree", () => {
  const html = renderToStaticMarkup(<Skeleton className="h-4 rounded-xl" />);

  expect(html).toContain("bg-text-primary/10");
  expect(html).toContain("motion-safe:animate-pulse");
  expect(html).toContain('aria-hidden="true"');
  expect(html).toContain("rounded-xl");
});
