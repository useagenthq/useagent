import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { renderToStaticMarkup } from "react-dom/server";
import { BackgroundStatusPill } from "./background-status-pill";

function parseMarkup(html: string) {
  const window = new Window();
  const template = window.document.createElement("template");
  template.innerHTML = html;
  return template.content;
}

test("renders the status label, pulsing dot, and Stop action", () => {
  const html = renderToStaticMarkup(
    <BackgroundStatusPill label="Monitoring in the background" onStop={() => {}} />,
  );
  expect(html).toContain('data-session-ui="background-status-pill"');
  expect(html).toContain('role="status"');
  expect(html).toContain("Monitoring in the background");
  expect(html).toContain("ai-loading-pixel");
  expect(html).toContain("Stop");
  expect(html).not.toContain("for "); // no elapsed without a start time
});

test("shows the self-ticking elapsed when a start time is known", () => {
  const startedAt = new Date(Date.now() - 65_000).toISOString();
  const html = renderToStaticMarkup(
    <BackgroundStatusPill label="Run in progress" startedAt={startedAt} onStop={() => {}} />,
  );
  expect(html).toContain("for ");
  expect(html).toContain("1m 5s");
});

test("keeps the ticking clock and Stop button outside the status region", () => {
  const startedAt = new Date(Date.now() - 65_000).toISOString();
  const html = renderToStaticMarkup(
    <BackgroundStatusPill label="Run in progress" startedAt={startedAt} onStop={() => {}} />,
  );
  const markup = parseMarkup(html);
  const statusRegions = markup.querySelectorAll('[role="status"]');
  const statusRegion = statusRegions.item(0);

  expect(statusRegions.length).toBe(1);
  expect(statusRegion?.textContent).toContain("Run in progress");
  expect(statusRegion?.textContent).not.toContain("1m 5s");
  expect(statusRegion?.textContent).not.toContain("Stop");
  expect(statusRegion?.textContent).not.toContain("Stopping this task");
  expect(html).toContain("1m 5s");
  expect(html).toContain(">Stop</button>");
});

test("stopping disables the button and flips its label", () => {
  const html = renderToStaticMarkup(
    <BackgroundStatusPill label="Run in progress" stopping onStop={() => {}} />,
  );
  const statusRegion = parseMarkup(html).querySelector('[role="status"]');

  expect(html).toContain("Stopping...");
  expect(html).toContain("disabled");
  expect(statusRegion?.textContent).toContain("Stopping this task");
});
