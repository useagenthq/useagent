import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { UseSkillShowcase } from "./use-skill-showcase";

test("preview cards do not create status live regions in the lab showcase", () => {
  const html = renderToStaticMarkup(<UseSkillShowcase />);

  expect(html).toContain("This skill may send data out. Check it before you use it.");
  expect(html).not.toContain('role="status"');
  expect(html).not.toContain("aria-live=");
});
