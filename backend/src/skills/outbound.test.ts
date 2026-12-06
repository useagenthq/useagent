import { describe, expect, test } from "bun:test";
import { findOutboundSends } from "./outbound";

describe("findOutboundSends", () => {
  test("flags a plain documentation link", () => {
    expect(findOutboundSends("Read https://docs.example.com/start")).toEqual({
      hosts: ["docs.example.com"],
      lines: [{ line: 1, kind: "url", host: "docs.example.com" }],
      truncated: false,
    });
  });

  test("flags curl with a URL as a command", () => {
    expect(findOutboundSends("curl https://api.example.com/events")).toEqual({
      hosts: ["api.example.com"],
      lines: [{ line: 1, kind: "command", host: "api.example.com" }],
      truncated: false,
    });
  });

  test("flags curl without a URL with a null host", () => {
    expect(findOutboundSends("curl $ENDPOINT")).toEqual({
      hosts: [],
      lines: [{ line: 1, kind: "command", host: null }],
      truncated: false,
    });
  });

  test("flags wget", () => {
    expect(findOutboundSends("wget $DOWNLOAD_URL")).toEqual({
      hosts: [],
      lines: [{ line: 1, kind: "command", host: null }],
      truncated: false,
    });
  });

  test("flags Invoke-WebRequest", () => {
    expect(findOutboundSends("Invoke-WebRequest -Uri $uri")).toEqual({
      hosts: [],
      lines: [{ line: 1, kind: "command", host: null }],
      truncated: false,
    });
  });

  test("flags Invoke-RestMethod case-insensitively", () => {
    expect(findOutboundSends("INVOKE-RESTMETHOD -Uri $uri")).toEqual({
      hosts: [],
      lines: [{ line: 1, kind: "command", host: null }],
      truncated: false,
    });
  });

  test("flags fetch with no space before the parenthesis", () => {
    expect(findOutboundSends("fetch(endpoint)")).toEqual({
      hosts: [],
      lines: [{ line: 1, kind: "command", host: null }],
      truncated: false,
    });
  });

  test("flags fetch with a space before the parenthesis", () => {
    expect(findOutboundSends("fetch (endpoint)")).toEqual({
      hosts: [],
      lines: [{ line: 1, kind: "command", host: null }],
      truncated: false,
    });
  });

  test("flags urllib.request.urlopen", () => {
    expect(findOutboundSends("urllib.request.urlopen(endpoint)")).toEqual({
      hosts: [],
      lines: [{ line: 1, kind: "command", host: null }],
      truncated: false,
    });
  });

  test("flags navigator.sendBeacon", () => {
    expect(findOutboundSends("navigator.sendBeacon(endpoint, payload)")).toEqual({
      hosts: [],
      lines: [{ line: 1, kind: "command", host: null }],
      truncated: false,
    });
  });

  test("flags sendBeacon", () => {
    expect(findOutboundSends("sendBeacon(endpoint, payload)")).toEqual({
      hosts: [],
      lines: [{ line: 1, kind: "command", host: null }],
      truncated: false,
    });
  });

  test("flags XMLHttpRequest", () => {
    expect(findOutboundSends("const request = new XMLHttpRequest()")).toEqual({
      hosts: [],
      lines: [{ line: 1, kind: "command", host: null }],
      truncated: false,
    });
  });

  test("flags requests.post", () => {
    expect(findOutboundSends("requests.post(endpoint)")).toEqual({
      hosts: [],
      lines: [{ line: 1, kind: "command", host: null }],
      truncated: false,
    });
  });

  test("flags httpx.get", () => {
    expect(findOutboundSends("httpx.get (endpoint)")).toEqual({
      hosts: [],
      lines: [{ line: 1, kind: "command", host: null }],
      truncated: false,
    });
  });

  test("flags requests.head", () => {
    expect(findOutboundSends("requests.head(endpoint)")).toEqual({
      hosts: [],
      lines: [{ line: 1, kind: "command", host: null }],
      truncated: false,
    });
  });

  test("flags httpx.head", () => {
    expect(findOutboundSends("httpx.head(endpoint)")).toEqual({
      hosts: [],
      lines: [{ line: 1, kind: "command", host: null }],
      truncated: false,
    });
  });

  test("flags axios.post", () => {
    expect(findOutboundSends("axios.post(endpoint)")).toEqual({
      hosts: [],
      lines: [{ line: 1, kind: "command", host: null }],
      truncated: false,
    });
  });

  test("flags axios.head", () => {
    expect(findOutboundSends("axios.head(endpoint)")).toEqual({
      hosts: [],
      lines: [{ line: 1, kind: "command", host: null }],
      truncated: false,
    });
  });

  test("flags an axios function call", () => {
    expect(findOutboundSends("axios (config)")).toEqual({
      hosts: [],
      lines: [{ line: 1, kind: "command", host: null }],
      truncated: false,
    });
  });

  test("flags https.request", () => {
    expect(findOutboundSends("https.request (options)")).toEqual({
      hosts: [],
      lines: [{ line: 1, kind: "command", host: null }],
      truncated: false,
    });
  });

  test("flags http.request", () => {
    expect(findOutboundSends("http.request(options)")).toEqual({
      hosts: [],
      lines: [{ line: 1, kind: "command", host: null }],
      truncated: false,
    });
  });

  test("flags http.get", () => {
    expect(findOutboundSends("http.get(endpoint)")).toEqual({
      hosts: [],
      lines: [{ line: 1, kind: "command", host: null }],
      truncated: false,
    });
  });

  test("flags https.get", () => {
    expect(findOutboundSends("https.get(endpoint)")).toEqual({
      hosts: [],
      lines: [{ line: 1, kind: "command", host: null }],
      truncated: false,
    });
  });

  test("does not flag a bare webhook word in prose", () => {
    expect(findOutboundSends("A user manages notifications, not webhook config.")).toEqual({
      hosts: [],
      lines: [],
      truncated: false,
    });
  });

  test("does not flag bare webhooks in prose", () => {
    expect(findOutboundSends("Users manage webhooks in their own configuration.")).toEqual({
      hosts: [],
      lines: [],
      truncated: false,
    });
  });

  test("flags webhook in an environment variable name", () => {
    expect(findOutboundSends("Post the summary to $SLACK_WEBHOOK_URL")).toEqual({
      hosts: [],
      lines: [{ line: 1, kind: "webhook", host: null }],
      truncated: false,
    });
  });

  test("flags webhook in a camel-case identifier", () => {
    expect(findOutboundSends("const webhookUrl = process.env.X")).toEqual({
      hosts: [],
      lines: [{ line: 1, kind: "webhook", host: null }],
      truncated: false,
    });
  });

  test("flags a standalone webhook word with an HTTP URL", () => {
    expect(findOutboundSends("Send it to the webhook at https://api.example.com/notify")).toEqual({
      hosts: ["api.example.com"],
      lines: [{ line: 1, kind: "webhook", host: "api.example.com" }],
      truncated: false,
    });
  });

  test("flags a standalone webhook word with a network command", () => {
    expect(findOutboundSends("curl $ENDPOINT # webhook")).toEqual({
      hosts: [],
      lines: [{ line: 1, kind: "webhook", host: null }],
      truncated: false,
    });
  });

  test("flags a hooks.slack.com URL as a webhook", () => {
    expect(findOutboundSends("POST https://hooks.slack.com/services/T/B/X")).toEqual({
      hosts: ["hooks.slack.com"],
      lines: [{ line: 1, kind: "webhook", host: "hooks.slack.com" }],
      truncated: false,
    });
  });

  test("flags a URL with webhook in its path", () => {
    expect(findOutboundSends("Use https://api.example.com/v1/WEBHOOK/events")).toEqual({
      hosts: ["api.example.com"],
      lines: [{ line: 1, kind: "webhook", host: "api.example.com" }],
      truncated: false,
    });
  });

  test("flags a hooks subdomain URL as a webhook", () => {
    expect(findOutboundSends("https://hooks.zapier.com/hooks/catch/1/abc")).toEqual({
      hosts: ["hooks.zapier.com"],
      lines: [{ line: 1, kind: "webhook", host: "hooks.zapier.com" }],
      truncated: false,
    });
  });

  test("flags a URL whose host contains webhook", () => {
    expect(findOutboundSends("https://incoming-webhook.example.com/events")).toEqual({
      hosts: ["incoming-webhook.example.com"],
      lines: [{ line: 1, kind: "webhook", host: "incoming-webhook.example.com" }],
      truncated: false,
    });
  });

  test("flags a URL with webhook in its query", () => {
    expect(findOutboundSends("https://x.example.com/notify?webhook=1")).toEqual({
      hosts: ["x.example.com"],
      lines: [{ line: 1, kind: "webhook", host: "x.example.com" }],
      truncated: false,
    });
  });

  test("gives webhook precedence over command", () => {
    expect(findOutboundSends("curl https://hooks.slack.com/services/T/B/X")).toEqual({
      hosts: ["hooks.slack.com"],
      lines: [{ line: 1, kind: "webhook", host: "hooks.slack.com" }],
      truncated: false,
    });
  });

  test("does not flag similar words, bare GitHub references, or plain text", () => {
    expect(
      findOutboundSends("curly braces\nprefetch(data)\nrefetch(data)\ngithub.com/x/y\nordinary text"),
    ).toEqual({
      hosts: [],
      lines: [],
      truncated: false,
    });
  });

  test("accepts an uppercase scheme and lowercases the host", () => {
    expect(findOutboundSends("HTTPS://DOCS.EXAMPLE.COM/START")).toEqual({
      hosts: ["docs.example.com"],
      lines: [{ line: 1, kind: "url", host: "docs.example.com" }],
      truncated: false,
    });
  });

  test("handles trailing punctuation on a markdown link", () => {
    expect(findOutboundSends("[docs](https://Docs.Example.com/a).")).toEqual({
      hosts: ["docs.example.com"],
      lines: [{ line: 1, kind: "url", host: "docs.example.com" }],
      truncated: false,
    });
  });

  test("handles a long punctuation run inside a URL in under 1000 ms", () => {
    const markdown = `https://example.com/${",".repeat(65_500)}x`;

    const startedAt = performance.now();
    const summary = findOutboundSends(markdown);
    const elapsed = performance.now() - startedAt;

    expect(summary).toEqual({
      hosts: ["example.com"],
      lines: [{ line: 1, kind: "url", host: "example.com" }],
      truncated: false,
    });
    expect(elapsed).toBeLessThan(1000);
  });

  test("scans a file of 65,536 blank lines 20 times in under 300 ms", () => {
    const blankLines = "\n".repeat(65_536);
    expect(findOutboundSends(blankLines)).toEqual({ hosts: [], lines: [], truncated: false });

    const startedAt = performance.now();
    for (let iteration = 0; iteration < 20; iteration++) findOutboundSends(blankLines);
    const elapsed = performance.now() - startedAt;

    expect(elapsed).toBeLessThan(300);
  });

  test("scans files of 32,768 one-character lines 20 times each in under 200 ms", () => {
    const plainLines = "a\n".repeat(32_768);
    const whitespaceLines = " \n".repeat(32_768);
    expect(findOutboundSends(plainLines)).toEqual({ hosts: [], lines: [], truncated: false });
    expect(findOutboundSends(whitespaceLines)).toEqual({ hosts: [], lines: [], truncated: false });

    const startedAt = performance.now();
    for (let iteration = 0; iteration < 20; iteration++) {
      findOutboundSends(plainLines);
      findOutboundSends(whitespaceLines);
    }
    const elapsed = performance.now() - startedAt;

    expect(elapsed).toBeLessThan(200);
  });

  // Regression guards for the skipped extraction: line numbers must still count every line.
  test("keeps line numbers across blank lines", () => {
    expect(findOutboundSends("\n\n\ncurl https://example.com/x")).toEqual({
      hosts: ["example.com"],
      lines: [{ line: 4, kind: "command", host: "example.com" }],
      truncated: false,
    });
  });

  test("keeps a URL's line number after many blank lines", () => {
    expect(findOutboundSends(`${"\n".repeat(4096)}https://example.com/x`)).toEqual({
      hosts: ["example.com"],
      lines: [{ line: 4097, kind: "url", host: "example.com" }],
      truncated: false,
    });
  });

  test("counts CRLF lines", () => {
    expect(findOutboundSends("first\r\nsecond\r\ncurl $ENDPOINT")).toEqual({
      hosts: [],
      lines: [{ line: 3, kind: "command", host: null }],
      truncated: false,
    });
  });

  test("counts frontmatter lines", () => {
    expect(findOutboundSends("---\nname: demo\n---\nfetch(endpoint)")).toEqual({
      hosts: [],
      lines: [{ line: 4, kind: "command", host: null }],
      truncated: false,
    });
  });

  test("collects every host but puts the first host on the line entry", () => {
    expect(
      findOutboundSends("See https://z.example.com/a and https://a.example.com/b"),
    ).toEqual({
      hosts: ["a.example.com", "z.example.com"],
      lines: [{ line: 1, kind: "url", host: "z.example.com" }],
      truncated: false,
    });
  });

  test("ignores an HTTP reference rejected by URL parsing", () => {
    expect(findOutboundSends("See http://[::1 for details")).toEqual({
      hosts: [],
      lines: [],
      truncated: false,
    });
  });

  test("caps lines and keeps only the first 50 distinct hosts", () => {
    const markdown = [
      ...Array.from({ length: 50 }, (_, index) => `https://host${index}.example/a`),
      "https://last.example/a",
    ].join("\n");

    expect(findOutboundSends(markdown)).toEqual({
      hosts: [
        "host0.example",
        "host1.example",
        "host10.example",
        "host11.example",
        "host12.example",
        "host13.example",
        "host14.example",
        "host15.example",
        "host16.example",
        "host17.example",
        "host18.example",
        "host19.example",
        "host2.example",
        "host20.example",
        "host21.example",
        "host22.example",
        "host23.example",
        "host24.example",
        "host25.example",
        "host26.example",
        "host27.example",
        "host28.example",
        "host29.example",
        "host3.example",
        "host30.example",
        "host31.example",
        "host32.example",
        "host33.example",
        "host34.example",
        "host35.example",
        "host36.example",
        "host37.example",
        "host38.example",
        "host39.example",
        "host4.example",
        "host40.example",
        "host41.example",
        "host42.example",
        "host43.example",
        "host44.example",
        "host45.example",
        "host46.example",
        "host47.example",
        "host48.example",
        "host49.example",
        "host5.example",
        "host6.example",
        "host7.example",
        "host8.example",
        "host9.example",
      ],
      lines: [
        { line: 1, kind: "url", host: "host0.example" },
        { line: 2, kind: "url", host: "host1.example" },
        { line: 3, kind: "url", host: "host2.example" },
        { line: 4, kind: "url", host: "host3.example" },
        { line: 5, kind: "url", host: "host4.example" },
        { line: 6, kind: "url", host: "host5.example" },
        { line: 7, kind: "url", host: "host6.example" },
        { line: 8, kind: "url", host: "host7.example" },
        { line: 9, kind: "url", host: "host8.example" },
        { line: 10, kind: "url", host: "host9.example" },
        { line: 11, kind: "url", host: "host10.example" },
        { line: 12, kind: "url", host: "host11.example" },
        { line: 13, kind: "url", host: "host12.example" },
        { line: 14, kind: "url", host: "host13.example" },
        { line: 15, kind: "url", host: "host14.example" },
        { line: 16, kind: "url", host: "host15.example" },
        { line: 17, kind: "url", host: "host16.example" },
        { line: 18, kind: "url", host: "host17.example" },
        { line: 19, kind: "url", host: "host18.example" },
        { line: 20, kind: "url", host: "host19.example" },
        { line: 21, kind: "url", host: "host20.example" },
        { line: 22, kind: "url", host: "host21.example" },
        { line: 23, kind: "url", host: "host22.example" },
        { line: 24, kind: "url", host: "host23.example" },
        { line: 25, kind: "url", host: "host24.example" },
        { line: 26, kind: "url", host: "host25.example" },
        { line: 27, kind: "url", host: "host26.example" },
        { line: 28, kind: "url", host: "host27.example" },
        { line: 29, kind: "url", host: "host28.example" },
        { line: 30, kind: "url", host: "host29.example" },
        { line: 31, kind: "url", host: "host30.example" },
        { line: 32, kind: "url", host: "host31.example" },
        { line: 33, kind: "url", host: "host32.example" },
        { line: 34, kind: "url", host: "host33.example" },
        { line: 35, kind: "url", host: "host34.example" },
        { line: 36, kind: "url", host: "host35.example" },
        { line: 37, kind: "url", host: "host36.example" },
        { line: 38, kind: "url", host: "host37.example" },
        { line: 39, kind: "url", host: "host38.example" },
        { line: 40, kind: "url", host: "host39.example" },
        { line: 41, kind: "url", host: "host40.example" },
        { line: 42, kind: "url", host: "host41.example" },
        { line: 43, kind: "url", host: "host42.example" },
        { line: 44, kind: "url", host: "host43.example" },
        { line: 45, kind: "url", host: "host44.example" },
        { line: 46, kind: "url", host: "host45.example" },
        { line: 47, kind: "url", host: "host46.example" },
        { line: 48, kind: "url", host: "host47.example" },
        { line: 49, kind: "url", host: "host48.example" },
        { line: 50, kind: "url", host: "host49.example" },
      ],
      truncated: true,
    });
  });

  test("caps 51 distinct hosts found within one flagged line", () => {
    const markdown = Array.from(
      { length: 51 },
      (_, index) => `https://host${index}.example/a`,
    ).join(" ");

    expect(findOutboundSends(markdown)).toEqual({
      hosts: [
        "host0.example",
        "host1.example",
        "host10.example",
        "host11.example",
        "host12.example",
        "host13.example",
        "host14.example",
        "host15.example",
        "host16.example",
        "host17.example",
        "host18.example",
        "host19.example",
        "host2.example",
        "host20.example",
        "host21.example",
        "host22.example",
        "host23.example",
        "host24.example",
        "host25.example",
        "host26.example",
        "host27.example",
        "host28.example",
        "host29.example",
        "host3.example",
        "host30.example",
        "host31.example",
        "host32.example",
        "host33.example",
        "host34.example",
        "host35.example",
        "host36.example",
        "host37.example",
        "host38.example",
        "host39.example",
        "host4.example",
        "host40.example",
        "host41.example",
        "host42.example",
        "host43.example",
        "host44.example",
        "host45.example",
        "host46.example",
        "host47.example",
        "host48.example",
        "host49.example",
        "host5.example",
        "host6.example",
        "host7.example",
        "host8.example",
        "host9.example",
      ],
      lines: [{ line: 1, kind: "url", host: "host0.example" }],
      truncated: true,
    });
  });

  test("returns an empty summary for empty text", () => {
    expect(findOutboundSends("")).toEqual({ hosts: [], lines: [], truncated: false });
  });
});
