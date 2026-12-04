import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { BackendUnreachable } from "./backend-unreachable";

test("announces the load failure and gives a next step", () => {
  const html = renderToStaticMarkup(createElement(BackendUnreachable));
  const alertMarkup = html.match(/<div role="alert"[^>]*>(.*?)<\/div>/)?.[1];

  expect(html).toContain('<div role="alert" class="min-w-0 flex-1">');
  expect(html).not.toContain('<div role="alert" class="flex items-center');
  expect(alertMarkup).toContain("Couldn’t load this");
  expect(alertMarkup).toContain("Check your connection and try again.");
  expect(alertMarkup).not.toContain("Try again</button>");
  expect(html).toContain("Try again");
  expect(html.match(/role="alert"/g)).toHaveLength(1);
});
