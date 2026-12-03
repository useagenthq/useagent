import { expect, test } from "bun:test";
import { RiBook3Line } from "@remixicon/react";
import { renderToStaticMarkup } from "react-dom/server";

import { SidebarNavItem } from "./sidebar-nav";

test("sidebar page links use the shared rounded keyboard focus ring", () => {
  for (const active of [false, true]) {
    const html = renderToStaticMarkup(
      <SidebarNavItem href="/artifacts" icon={RiBook3Line} label="Artifacts" active={active} />,
    );
    const link = html.match(/<a[^>]*>/)?.[0] ?? "";

    expect(link).toContain("rounded-2lg");
    expect(link).toContain("focus-visible:outline-hidden");
    expect(link).not.toContain("outline-none");
    expect(link).toContain("focus-visible:bg-background-secondary-hover");
    expect(link).toContain("focus-visible:text-text-primary");
    expect(link).toContain("focus-visible:ring-2");
    expect(link).toContain("focus-visible:ring-inset");
    expect(link).toContain("focus-visible:ring-border-focus-ring");
  }
});
