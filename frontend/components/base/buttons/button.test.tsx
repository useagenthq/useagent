import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { Button, ButtonLink } from "./button";

function TestIcon() {
  return <svg />;
}

test("medium icon-only buttons remain square after the density pass", () => {
  const html = renderToStaticMarkup(<Button iconOnly leadingIcon={TestIcon} aria-label="Add" />);

  expect(html).toContain("size-8");
  expect(html).toContain("p-0");
});

test("ghost buttons use primary text only while enabled interaction surfaces are shown", () => {
  const html = renderToStaticMarkup(<Button variant="ghost">Quiet action</Button>);
  const disabledHtml = renderToStaticMarkup(
    <Button variant="ghost" disabled>
      Quiet action
    </Button>,
  );
  const ariaDisabledHtml = renderToStaticMarkup(
    <ButtonLink variant="ghost" href="/quiet-action" aria-disabled>
      Quiet action
    </ButtonLink>,
  );

  expect(html).toContain("text-button-ghost-foreground");
  expect(html).toContain("hover:text-text-primary");
  expect(html).toContain("active:text-text-primary");
  expect(disabledHtml).toContain("disabled:text-button-ghost-disabled-foreground");
  expect(disabledHtml).toContain("disabled:hover:text-button-ghost-disabled-foreground");
  expect(disabledHtml).toContain("disabled:active:text-button-ghost-disabled-foreground");
  expect(ariaDisabledHtml).toContain("aria-disabled:text-button-ghost-disabled-foreground");
  expect(ariaDisabledHtml).toContain("aria-disabled:hover:text-button-ghost-disabled-foreground");
  expect(ariaDisabledHtml).toContain("aria-disabled:active:text-button-ghost-disabled-foreground");
});
