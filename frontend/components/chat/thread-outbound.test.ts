import { describe, expect, spyOn, test } from "bun:test";
import { MAX_COMMAND_READ_CHARS, threadOutbound } from "./thread-outbound";
import type { ApiStep } from "./types";

function step(id: string, code: Record<string, unknown> | null, codeJson?: string): ApiStep {
  return {
    id,
    run_id: "run-1",
    idx: 1,
    kind: "command",
    label: "Execute",
    chip: null,
    code_json: codeJson ?? (code === null ? null : JSON.stringify(code)),
    created_at: "2030-01-01T00:00:00Z",
  };
}

const collect = (steps: ApiStep[]) => threadOutbound([{ steps }]);

describe("threadOutbound", () => {
  test("reads a direct fetch tool URL from input.url", () => {
    expect(
      collect([
        step("direct-fetch", {
          tool: "fetch",
          input: { url: "https://direct-fetch.example.com/private" },
        }),
      ]),
    ).toEqual({
      hosts: [{ host: "direct-fetch.example.com", count: 1 }],
      truncated: false,
    });
  });

  test("reads a web_search tool URL from input.url", () => {
    expect(
      collect([
        step("search-url", {
          tool: "web_search",
          input: { url: "https://search-url.example.com/results?q=private" },
        }),
      ]),
    ).toEqual({
      hosts: [{ host: "search-url.example.com", count: 1 }],
      truncated: false,
    });
  });

  test("reads a gateway bridge URL from input.name and arguments.url", () => {
    expect(
      collect([
        step("gateway-name", {
          tool: "gateway_tool_call",
          input: {
            name: "web_fetch",
            arguments: { url: "https://gateway-name.example.com/guide" },
          },
        }),
      ]),
    ).toEqual({
      hosts: [{ host: "gateway-name.example.com", count: 1 }],
      truncated: false,
    });
  });

  test("reads direct and bridged fetch-tool URLs without retaining paths, queries, or bodies", () => {
    const result = collect([
      step("claude", {
        tool: "WebFetch",
        input: {
          url: "https://API.Example.com/private/path?token=secret",
          body: "request-body-secret",
        },
      }),
      step("codex", {
        tool: "execute",
        input: {
          tool: "web_fetch",
          arguments: { url: "https://docs.example.org/guide#install" },
        },
      }),
    ]);

    expect(result).toEqual({
      hosts: [
        { host: "api.example.com", count: 1 },
        { host: "docs.example.org", count: 1 },
      ],
      truncated: false,
    });
    expect(JSON.stringify(result)).not.toContain("private/path");
    expect(JSON.stringify(result)).not.toContain("token=secret");
    expect(JSON.stringify(result)).not.toContain("request-body-secret");
  });

  test("reads URLs from curl and wget shell commands", () => {
    expect(
      collect([
        step("curl", {
          tool: "bash",
          input: { command: "curl https://one.example.com/api" },
        }),
        step("wget", {
          tool: "execute",
          input: { command: ["wget", "https://two.example.com/archive.zip"] },
        }),
        step("ipv6", {
          tool: "bash",
          input: { command: "curl https://[2606:4700:4700::1111]/dns" },
        }),
      ]),
    ).toEqual({
      hosts: [
        { host: "[2606:4700:4700::1111]", count: 1 },
        { host: "one.example.com", count: 1 },
        { host: "two.example.com", count: 1 },
      ],
      truncated: false,
    });
  });

  test("reads a URL from Invoke-WebRequest", () => {
    expect(
      collect([
        step("invoke-web-request", {
          tool: "bash",
          input: {
            command: "pwsh -Command 'Invoke-WebRequest https://powershell-web.example.com/status'",
          },
        }),
      ]),
    ).toEqual({
      hosts: [{ host: "powershell-web.example.com", count: 1 }],
      truncated: false,
    });
  });

  test("reads a URL from Invoke-RestMethod", () => {
    expect(
      collect([
        step("invoke-rest-method", {
          tool: "bash",
          input: {
            command: "pwsh -Command 'Invoke-RestMethod https://powershell-rest.example.com/items'",
          },
        }),
      ]),
    ).toEqual({
      hosts: [{ host: "powershell-rest.example.com", count: 1 }],
      truncated: false,
    });
  });

  test('reads a URL from fetch("https://...")', () => {
    expect(
      collect([
        step("fetch-call", {
          tool: "bash",
          input: { command: `node -e 'fetch("https://fetch-client.example.com/data")'` },
        }),
      ]),
    ).toEqual({
      hosts: [{ host: "fetch-client.example.com", count: 1 }],
      truncated: false,
    });
  });

  test('reads a URL from urlopen("https://...")', () => {
    expect(
      collect([
        step("urlopen-call", {
          tool: "bash",
          input: { command: `python -c 'urlopen("https://urlopen-client.example.com/data")'` },
        }),
      ]),
    ).toEqual({
      hosts: [{ host: "urlopen-client.example.com", count: 1 }],
      truncated: false,
    });
  });

  test("reads URLs from requests.get and requests.post", () => {
    expect(
      collect([
        step("requests-get", {
          tool: "bash",
          input: { command: `python -c 'requests.get("https://requests-get.example.com/a")'` },
        }),
        step("requests-post", {
          tool: "bash",
          input: { command: `python -c 'requests.post("https://requests-post.example.com/b")'` },
        }),
      ]),
    ).toEqual({
      hosts: [
        { host: "requests-get.example.com", count: 1 },
        { host: "requests-post.example.com", count: 1 },
      ],
      truncated: false,
    });
  });

  test("reads a URL from httpx.get", () => {
    expect(
      collect([
        step("httpx-get", {
          tool: "bash",
          input: { command: `python -c 'httpx.get("https://httpx-client.example.com/a")'` },
        }),
      ]),
    ).toEqual({
      hosts: [{ host: "httpx-client.example.com", count: 1 }],
      truncated: false,
    });
  });

  test("reads a URL from axios.get", () => {
    expect(
      collect([
        step("axios-get", {
          tool: "bash",
          input: { command: `node -e 'axios.get("https://axios-get.example.com/a")'` },
        }),
      ]),
    ).toEqual({
      hosts: [{ host: "axios-get.example.com", count: 1 }],
      truncated: false,
    });
  });

  test("reads a URL from bare axios", () => {
    expect(
      collect([
        step("axios-bare", {
          tool: "bash",
          input: { command: `node -e 'axios("https://axios-bare.example.com/a")'` },
        }),
      ]),
    ).toEqual({
      hosts: [{ host: "axios-bare.example.com", count: 1 }],
      truncated: false,
    });
  });

  test("reads a URL from https.get", () => {
    expect(
      collect([
        step("https-get", {
          tool: "bash",
          input: { command: `node -e 'https.get("https://https-get.example.com/a")'` },
        }),
      ]),
    ).toEqual({
      hosts: [{ host: "https-get.example.com", count: 1 }],
      truncated: false,
    });
  });

  test("reads a URL from http.request", () => {
    expect(
      collect([
        step("http-request", {
          tool: "bash",
          input: { command: `node -e 'http.request("https://http-request.example.com/a")'` },
        }),
      ]),
    ).toEqual({
      hosts: [{ host: "http-request.example.com", count: 1 }],
      truncated: false,
    });
  });

  test("reads a network-command URL from a heredoc body", () => {
    expect(
      collect([
        step("heredoc-curl", {
          tool: "bash",
          input: { command: 'bash <<"EOF"\ncurl https://heredoc.example.com\nEOF' },
        }),
      ]),
    ).toEqual({
      hosts: [{ host: "heredoc.example.com", count: 1 }],
      truncated: false,
    });
  });

  test("ignores a URL on a heredoc line without a network command", () => {
    expect(
      collect([
        step("heredoc-variable", {
          tool: "bash",
          input: {
            command: `python - <<'EOF'\nu = "https://api.example.org"\nrequests.get(u)\nEOF`,
          },
        }),
      ]),
    ).toEqual({ hosts: [], truncated: false });
  });

  test("drops a bare origin that shell or grouping punctuation follows", () => {
    expect(
      collect([
        step("punctuation", {
          tool: "bash",
          input: {
            command:
              "curl https://paren-close.example.com) https://paren-open.example.com( https://square-close.example.com] https://square-open.example.com[ https://brace-close.example.com} https://brace-open.example.com{ https://comma.example.com, https://semicolon.example.com; curl https://pipe.example.com| curl https://amp.example.com&",
          },
        }),
      ]),
    ).toEqual({ hosts: [], truncated: false });
  });

  test("drops a bare origin that shell syntax follows without a space", () => {
    expect(
      collect([
        step("semicolon", {
          tool: "bash",
          input: { command: "curl https://api.example.com; echo done" },
        }),
        step("subshell", {
          tool: "bash",
          input: { command: "$(curl -s https://api.example.com)" },
        }),
        step("comma", {
          tool: "bash",
          input: { command: "curl https://api.example.com," },
        }),
      ]),
    ).toEqual({ hosts: [], truncated: false });
  });

  test("reads a bare origin that an ASCII space, tab, newline or the end follows", () => {
    expect(
      collect([
        step("end", { tool: "bash", input: { command: "curl https://end.example.com" } }),
        step("space", {
          tool: "bash",
          input: { command: "curl https://space.example.com -o out.html" },
        }),
        step("tab", { tool: "bash", input: { command: "curl\thttps://tab.example.com\t-o out" } }),
        step("newline", {
          tool: "bash",
          input: { command: "curl https://newline.example.com\necho done" },
        }),
        step("pipe", {
          tool: "bash",
          input: { command: "curl -s https://pipe.example.com | jq ." },
        }),
      ]),
    ).toEqual({
      hosts: [
        { host: "end.example.com", count: 1 },
        { host: "newline.example.com", count: 1 },
        { host: "pipe.example.com", count: 1 },
        { host: "space.example.com", count: 1 },
        { host: "tab.example.com", count: 1 },
      ],
      truncated: false,
    });
  });

  test("ignores a URL in a command without a known network command", () => {
    expect(
      collect([
        step("echo", {
          tool: "shell",
          input: { command: "echo https://not-contacted.example.com/path" },
        }),
      ]),
    ).toEqual({ hosts: [], truncated: false });
  });

  test("collects URLs only from simple command segments that name a network command", () => {
    expect(
      collect([
        step("mixed", {
          tool: "bash",
          input: {
            command:
              "curl https://a.example.com; echo https://b.example.com\necho https://c.example.com && wget https://d.example.com || echo https://e.example.com | curl https://f.example.com & echo https://g.example.com",
          },
        }),
        step("named-by-call", {
          tool: "bash",
          input: { command: "echo curl https://x.example.com" },
        }),
      ]),
    ).toEqual({
      hosts: [
        { host: "d.example.com", count: 1 },
        { host: "f.example.com", count: 1 },
        { host: "x.example.com", count: 1 },
      ],
      truncated: false,
    });
  });

  test("joins LF and CRLF shell continuations before splitting command segments", () => {
    expect(
      collect([
        step("lf", {
          tool: "bash",
          input: { command: "curl -sS \\\n  https://api.github.com/repos/x/y" },
        }),
      ]),
    ).toEqual({
      hosts: [{ host: "api.github.com", count: 1 }],
      truncated: false,
    });
    expect(
      collect([
        step("crlf", {
          tool: "bash",
          input: { command: "curl -sS \\\r\n  https://api.github.com/repos/x/y" },
        }),
      ]),
    ).toEqual({
      hosts: [{ host: "api.github.com", count: 1 }],
      truncated: false,
    });
  });

  test("normalizes a trailing root dot before filtering and counting", () => {
    expect(
      collect([
        step("root-dot", { tool: "webfetch", input: { url: "https://Example.COM./a" } }),
        step("plain", { tool: "webfetch", input: { url: "https://example.com/b" } }),
        step("localhost-dot", {
          tool: "webfetch",
          input: { url: "http://localhost./c" },
        }),
        step("sub-localhost-dot", {
          tool: "webfetch",
          input: { url: "http://api.localhost./d" },
        }),
      ]),
    ).toEqual({
      hosts: [{ host: "example.com", count: 2 }],
      truncated: false,
    });
  });

  test("ignores sandbox-local hosts", () => {
    expect(
      collect([
        step("localhost", { tool: "webfetch", input: { url: "http://localhost:3000/a" } }),
        step("sub-localhost", {
          tool: "webfetch",
          input: { url: "https://api.localhost/b" },
        }),
        step("loopback-v4", { tool: "webfetch", input: { url: "http://127.25.1.9/c" } }),
        step("loopback-v6", { tool: "webfetch", input: { url: "http://[::1]/d" } }),
        step("unspecified", { tool: "webfetch", input: { url: "http://0.0.0.0/e" } }),
        step("unspecified-v6", { tool: "webfetch", input: { url: "http://[::]/f" } }),
      ]),
    ).toEqual({ hosts: [], truncated: false });
  });

  test("ignores private IPv4, private IPv6, and internal DNS names", () => {
    expect(
      collect([
        step("private-10", { tool: "webfetch", input: { url: "https://10.20.30.40/a" } }),
        step("private-172-low", {
          tool: "webfetch",
          input: { url: "https://172.16.0.1/b" },
        }),
        step("private-172-high", {
          tool: "webfetch",
          input: { url: "https://172.31.255.255/c" },
        }),
        step("private-192", {
          tool: "webfetch",
          input: { url: "https://192.168.12.1/d" },
        }),
        step("link-local-v4", {
          tool: "webfetch",
          input: { url: "https://169.254.8.9/e" },
        }),
        step("link-local-v6-low", {
          tool: "webfetch",
          input: { url: "https://[fe80::1]/f" },
        }),
        step("link-local-v6-high", {
          tool: "webfetch",
          input: { url: "https://[febf::1]/g" },
        }),
        step("unique-local-v6-low", {
          tool: "webfetch",
          input: { url: "https://[fc00::1]/h" },
        }),
        step("unique-local-v6-high", {
          tool: "webfetch",
          input: { url: "https://[fdff::1]/i" },
        }),
        step("mapped-loopback", {
          tool: "webfetch",
          input: { url: "https://[::ffff:127.25.1.9]/j" },
        }),
        step("mapped-private-10", {
          tool: "webfetch",
          input: { url: "https://[::ffff:10.1.2.3]/k" },
        }),
        step("mapped-link-local", {
          tool: "webfetch",
          input: { url: "https://[::ffff:169.254.1.2]/l" },
        }),
        step("mapped-private-192", {
          tool: "webfetch",
          input: { url: "https://[::ffff:192.168.1.2]/m" },
        }),
        step("mapped-private-hex", {
          tool: "webfetch",
          input: { url: "https://[::ffff:a01:203]/n" },
        }),
        step("internal-name", {
          tool: "webfetch",
          input: { url: "https://service.corp.internal/o" },
        }),
        step("local-name", {
          tool: "webfetch",
          input: { url: "https://service.mesh.local/p" },
        }),
      ]),
    ).toEqual({ hosts: [], truncated: false });
  });

  test("ignores single-label, shared, multicast, reserved, and site-local hosts", () => {
    expect(
      collect([
        step("single-label", { tool: "webfetch", input: { url: "https://service/path" } }),
        step("shared", { tool: "webfetch", input: { url: "https://100.64.0.1/a" } }),
        step("site-local-v6", { tool: "webfetch", input: { url: "https://[fec0::1]/b" } }),
        step("multicast-v6", { tool: "webfetch", input: { url: "https://[ff02::1]/c" } }),
        step("multicast-v4", { tool: "webfetch", input: { url: "https://224.0.0.1/d" } }),
        step("reserved-v4", { tool: "webfetch", input: { url: "https://240.0.0.1/e" } }),
        step("broadcast-v4", {
          tool: "webfetch",
          input: { url: "https://255.255.255.255/f" },
        }),
        step("mapped-shared", {
          tool: "webfetch",
          input: { url: "https://[::ffff:100.64.0.1]/g" },
        }),
      ]),
    ).toEqual({ hosts: [], truncated: false });
  });

  test("ignores documentation, benchmark, and special-purpose address ranges", () => {
    expect(
      collect([
        step("ietf-protocol", { tool: "webfetch", input: { url: "https://192.0.0.1/a" } }),
        step("documentation-1", {
          tool: "webfetch",
          input: { url: "https://192.0.2.1/b" },
        }),
        step("benchmark", { tool: "webfetch", input: { url: "https://198.18.0.1/c" } }),
        step("documentation-2", {
          tool: "webfetch",
          input: { url: "https://198.51.100.1/d" },
        }),
        step("documentation-3", {
          tool: "webfetch",
          input: { url: "https://203.0.113.1/e" },
        }),
        step("documentation-v6", {
          tool: "webfetch",
          input: { url: "https://[2001:db8::1]/f" },
        }),
        step("mapped-ietf-protocol", {
          tool: "webfetch",
          input: { url: "https://[::ffff:192.0.0.1]/g" },
        }),
        step("mapped-documentation-1", {
          tool: "webfetch",
          input: { url: "https://[::ffff:192.0.2.1]/h" },
        }),
        step("mapped-benchmark", {
          tool: "webfetch",
          input: { url: "https://[::ffff:198.18.0.1]/i" },
        }),
        step("mapped-documentation-2", {
          tool: "webfetch",
          input: { url: "https://[::ffff:198.51.100.1]/j" },
        }),
        step("mapped-documentation-3", {
          tool: "webfetch",
          input: { url: "https://[::ffff:203.0.113.1]/k" },
        }),
      ]),
    ).toEqual({ hosts: [], truncated: false });
  });

  test("keeps the reachable IPv4 and IPv6 carve-outs", () => {
    expect(
      collect([
        step("v4-anycast-9", { tool: "fetch", input: { url: "https://192.0.0.9/a" } }),
        step("v4-anycast-10", { tool: "fetch", input: { url: "https://192.0.0.10/b" } }),
        step("nat64-public", {
          tool: "fetch",
          input: { url: "https://[64:ff9b::808:808]/c" },
        }),
        step("pcp-anycast", { tool: "fetch", input: { url: "https://[2001:1::1]/d" } }),
        step("turn-anycast", { tool: "fetch", input: { url: "https://[2001:1::2]/d2" } }),
        step("dns-anycast", { tool: "fetch", input: { url: "https://[2001:1::3]/d3" } }),
        step("amt", { tool: "fetch", input: { url: "https://[2001:3::1]/e" } }),
        step("as112", { tool: "fetch", input: { url: "https://[2001:4:112::1]/f" } }),
        step("orchid-v2", { tool: "fetch", input: { url: "https://[2001:20::1]/g" } }),
        step("drone", { tool: "fetch", input: { url: "https://[2001:30::1]/h" } }),
      ]),
    ).toEqual({
      hosts: [
        { host: "192.0.0.10", count: 1 },
        { host: "192.0.0.9", count: 1 },
        { host: "[2001:1::1]", count: 1 },
        { host: "[2001:1::2]", count: 1 },
        { host: "[2001:1::3]", count: 1 },
        { host: "[2001:20::1]", count: 1 },
        { host: "[2001:30::1]", count: 1 },
        { host: "[2001:3::1]", count: 1 },
        { host: "[2001:4:112::1]", count: 1 },
        { host: "[64:ff9b::808:808]", count: 1 },
      ],
      truncated: false,
    });
  });

  test("leaves out non-globally-reachable IPv4 and IPv6 literals", () => {
    expect(
      collect([
        step("v4-broad-range", { tool: "fetch", input: { url: "https://192.0.0.8/a" } }),
        step("returned-6bone", { tool: "fetch", input: { url: "https://[3ffe::1]/b" } }),
        step("nat64-private", {
          tool: "fetch",
          input: { url: "https://[64:ff9b::a00:1]/c" },
        }),
        step("local-nat64", {
          tool: "fetch",
          input: { url: "https://[64:ff9b:1::1]/d" },
        }),
        step("ietf-not-carved-out", {
          tool: "fetch",
          input: { url: "https://[2001:1::4]/e" },
        }),
        step("benchmark", { tool: "fetch", input: { url: "https://[2001:2::1]/f" } }),
        step("ietf-base", { tool: "fetch", input: { url: "https://[2001::1]/g" } }),
        step("6a44-relay", { tool: "fetch", input: { url: "https://192.88.99.2/h" } }),
        step("mapped-6a44-relay", {
          tool: "fetch",
          input: { url: "https://[::ffff:192.88.99.2]/i" },
        }),
        step("nat64-6a44-relay", {
          tool: "fetch",
          input: { url: "https://[64:ff9b::c058:6302]/j" },
        }),
      ]),
    ).toEqual({ hosts: [], truncated: false });
  });

  test("keeps public controls outside the special-purpose address ranges", () => {
    expect(
      collect([
        step("after-benchmark", {
          tool: "webfetch",
          input: { url: "https://198.20.0.1/a" },
        }),
        step("after-documentation", {
          tool: "webfetch",
          input: { url: "https://203.0.114.1/b" },
        }),
        step("after-documentation-v6", {
          tool: "webfetch",
          input: { url: "https://[2001:db9::1]/c" },
        }),
      ]),
    ).toEqual({
      hosts: [
        { host: "198.20.0.1", count: 1 },
        { host: "203.0.114.1", count: 1 },
        { host: "[2001:db9::1]", count: 1 },
      ],
      truncated: false,
    });
  });

  test("ignores reserved DNS names and keeps similar public names", () => {
    expect(
      collect([
        step("test", { tool: "webfetch", input: { url: "https://service.test/a" } }),
        step("invalid", {
          tool: "webfetch",
          input: { url: "https://service.invalid/b" },
        }),
        step("example", {
          tool: "webfetch",
          input: { url: "https://service.example/c" },
        }),
        step("home-arpa", {
          tool: "webfetch",
          input: { url: "https://service.home.arpa/d" },
        }),
        step("equal-test", { tool: "webfetch", input: { url: "https://test/e" } }),
        step("equal-invalid", { tool: "webfetch", input: { url: "https://invalid/f" } }),
        step("equal-example", { tool: "webfetch", input: { url: "https://example/g" } }),
        step("equal-home-arpa", {
          tool: "webfetch",
          input: { url: "https://home.arpa/h" },
        }),
        step("example-com", {
          tool: "webfetch",
          input: { url: "https://example.com/i" },
        }),
        step("contest", { tool: "webfetch", input: { url: "https://contest.io/j" } }),
      ]),
    ).toEqual({
      hosts: [
        { host: "contest.io", count: 1 },
        { host: "example.com", count: 1 },
      ],
      truncated: false,
    });
  });

  test("allows underscores in DNS labels", () => {
    expect(
      collect([
        step("underscore", {
          tool: "webfetch",
          input: { url: "https://my_bucket.s3.amazonaws.com/f" },
        }),
      ]),
    ).toEqual({
      hosts: [{ host: "my_bucket.s3.amazonaws.com", count: 1 }],
      truncated: false,
    });
  });

  test("keeps public IPv4 and IPv6 controls around the new exclusions", () => {
    expect(
      collect([
        step("public-v4", { tool: "webfetch", input: { url: "https://8.8.8.8/dns" } }),
        step("public-v6", {
          tool: "webfetch",
          input: { url: "https://[2001:4860:4860::8888]/dns" },
        }),
        step("after-shared", {
          tool: "webfetch",
          input: { url: "https://100.128.0.1/path" },
        }),
      ]),
    ).toEqual({
      hosts: [
        { host: "100.128.0.1", count: 1 },
        { host: "8.8.8.8", count: 1 },
        { host: "[2001:4860:4860::8888]", count: 1 },
      ],
      truncated: false,
    });
  });

  test("keeps public addresses immediately outside the IPv4 private ranges", () => {
    expect(
      collect([
        step("public-v4", { tool: "webfetch", input: { url: "https://8.8.8.8/dns" } }),
        step("before-link-local-v4", {
          tool: "webfetch",
          input: { url: "https://169.253.255.255/a" },
        }),
        step("after-link-local-v4", {
          tool: "webfetch",
          input: { url: "https://169.255.0.1/b" },
        }),
        step("before-private-172", {
          tool: "webfetch",
          input: { url: "https://172.15.255.255/c" },
        }),
        step("after-private-172", {
          tool: "webfetch",
          input: { url: "https://172.32.0.1/d" },
        }),
        step("before-mapped-loopback", {
          tool: "webfetch",
          input: { url: "https://[::ffff:126.1.2.3]/i" },
        }),
        step("after-mapped-loopback", {
          tool: "webfetch",
          input: { url: "https://[::ffff:128.1.2.3]/j" },
        }),
        step("public-mapped", {
          tool: "webfetch",
          input: { url: "https://[::ffff:8.8.8.8]/k" },
        }),
        step("internal-prefix", {
          tool: "webfetch",
          input: { url: "https://internal.example.com/l" },
        }),
        step("locality-suffix", {
          tool: "webfetch",
          input: { url: "https://service.locality/m" },
        }),
      ]),
    ).toEqual({
      hosts: [
        { host: "169.253.255.255", count: 1 },
        { host: "169.255.0.1", count: 1 },
        { host: "172.15.255.255", count: 1 },
        { host: "172.32.0.1", count: 1 },
        { host: "8.8.8.8", count: 1 },
        { host: "[::ffff:7e01:203]", count: 1 },
        { host: "[::ffff:8001:203]", count: 1 },
        { host: "[::ffff:808:808]", count: 1 },
        { host: "internal.example.com", count: 1 },
        { host: "service.locality", count: 1 },
      ],
      truncated: false,
    });
  });

  test("keeps only global-unicast IPv6 outside assignment and documentation ranges", () => {
    expect(
      collect([
        step("before-unique-local", {
          tool: "webfetch",
          input: { url: "https://[fbff::1]/before-unique-local" },
        }),
        step("before-link-local", {
          tool: "webfetch",
          input: { url: "https://[fe7f::1]/before-link-local" },
        }),
        step("reserved-fe00", { tool: "webfetch", input: { url: "https://[fe00::1]/a" } }),
        step("discard-prefix", { tool: "webfetch", input: { url: "https://[100::1]/b" } }),
        step("benchmark", { tool: "webfetch", input: { url: "https://[2001:2::1]/c" } }),
        step("ietf-protocol", { tool: "webfetch", input: { url: "https://[2001::1]/d" } }),
        step("documentation", { tool: "webfetch", input: { url: "https://[3fff::1]/e" } }),
        step("outside-global-unicast", {
          tool: "webfetch",
          input: { url: "https://[4000::1]/f" },
        }),
        step("google-public", {
          tool: "webfetch",
          input: { url: "https://[2001:4860:4860::8888]/g" },
        }),
        step("cloudflare-public", {
          tool: "webfetch",
          input: { url: "https://[2606:4700::1111]/h" },
        }),
        step("after-ietf-assignments", {
          tool: "webfetch",
          input: { url: "https://[2001:200::1]/i" },
        }),
        step("before-documentation", {
          tool: "webfetch",
          input: { url: "https://[3ffe:ffff::1]/j" },
        }),
        step("after-documentation", {
          tool: "webfetch",
          input: { url: "https://[3fff:1000::1]/k" },
        }),
        step("mapped-public", {
          tool: "webfetch",
          input: { url: "https://[::ffff:8.8.4.4]/l" },
        }),
      ]),
    ).toEqual({
      hosts: [
        { host: "[2001:200::1]", count: 1 },
        { host: "[2001:4860:4860::8888]", count: 1 },
        { host: "[2606:4700::1111]", count: 1 },
        { host: "[3fff:1000::1]", count: 1 },
        { host: "[::ffff:808:404]", count: 1 },
      ],
      truncated: false,
    });
  });

  test("ignores malformed and non-HTTP URLs", () => {
    expect(
      collect([
        step("fetch", { tool: "fetch", input: { url: "https://%" } }),
        step("curl", { tool: "bash", input: { command: "curl https://%" } }),
        step("ftp", { tool: "webfetch", input: { url: "ftp://files.example.com/archive" } }),
      ]),
    ).toEqual({ hosts: [], truncated: false });
  });

  test("ignores unexpanded variables and placeholders", () => {
    expect(
      collect([
        step("plain-variable", {
          tool: "bash",
          input: { command: "curl https://$API_HOST/v1" },
        }),
        step("braced-variable", {
          tool: "bash",
          // biome-ignore lint/suspicious/noTemplateCurlyInString: exact unexpanded shell variable under test
          input: { command: "curl https://${HOST}/x" },
        }),
        step("template-placeholder", {
          tool: "bash",
          input: { command: "curl https://{{host}}/x" },
        }),
      ]),
    ).toEqual({ hosts: [], truncated: false });
  });

  test("drops a URL with any userinfo, however clean", () => {
    const commands = [
      'curl "https://alice.secret,token@api.example.com/path"',
      'curl "https://alice.secret;token@api.example.com/path"',
      'curl "https://alice.secret&token@api.example.com/path"',
      'curl "https://alice.secret(token)@api.example.com/path"',
      "curl 'https://alice.secret:12345,token@api.example.com:8443/path'",
      "curl https://alice.secret:$TOKEN@api.example.com/path",
      "curl https://alice.ops@api.example.com/path",
      "curl https://@api.example.com/path",
      `node -e 'fetch("https://alice.secret@api.example.com/path")'`,
    ];

    expect(
      collect([
        ...commands.map((command, index) =>
          step(`userinfo-${index}`, { tool: "bash", input: { command } }),
        ),
        step("fetch-password", {
          tool: "webfetch",
          input: { url: "https://alice.ops:plainpass@api.example.com/path" },
        }),
        step("fetch-username", {
          tool: "webfetch",
          input: { url: "https://alice.ops@api.example.com/path" },
        }),
      ]),
    ).toEqual({ hosts: [], truncated: false });
  });

  test("drops an authority that a quote of any kind joins to more text", () => {
    const commands = [
      'curl "https://alice.secret"suffix@api.example.com/path',
      'curl "https://private.account"<redacted>.example.com/path',
      "curl 'https://alice.secret'suffix@api.example.com/path",
      "curl `echo https://alice.secret`suffix@api.example.com/path",
      "node -e 'fetch(`https://alice.secret`+`@api.example.com/path`)'",
      'curl "https://alice.secret"@api.example.com/path',
      "curl 'https://alice.secret'@api.example.com/path",
      'curl https://alice.secret"suffix"@api.example.com/path',
      `curl 'https://alice.secret:'"$TOKEN"'@api.example.com/path'`,
    ];

    expect(
      collect(
        commands.map((command, index) =>
          step(`joined-${index}`, { tool: "bash", input: { command } }),
        ),
      ),
    ).toEqual({ hosts: [], truncated: false });
  });

  test("drops an authority that a quoted space or later code may continue", () => {
    const commands = [
      'curl "https://alice.secret token@api.example.com/path"',
      "curl -d 'u=https://alice.secret token@api.example.com'",
      "cat <<EOF\nDon't forget\nEOF\ncurl -d 'u=https://alice.secret token@api.example.com'",
      "echo it's; curl -d 'u=https://alice.secret token@api.example.com'",
      `node -e 'fetch("https://alice.secret" + ":pw@api.example.com/x")'`,
      `python3 -c 'requests.get("https://alice.secret:" + pw + "@api.example.com")'`,
      `python3 -c 'print(requests.get("https://alice.secret").status_code)'`,
    ];

    expect(
      collect(
        commands.map((command, index) =>
          step(`continued-${index}`, { tool: "bash", input: { command } }),
        ),
      ),
    ).toEqual({ hosts: [], truncated: false });
  });

  test("drops an authority with an escaped or encoded @ or colon, or a second @", () => {
    const commands = [
      `node -e 'fetch("https://alice.secret\\x40api.example.com/path")'`,
      `node -e 'fetch("https://alice.secret\\u0040api.example.com/path")'`,
      `python3 -c 'urlopen("https://alice.secret\\x3apw\\x40api.example.com/")'`,
      `node -e 'fetch("https://alice.secret\\u003apw@api.example.com/path")'`,
      "curl https://alice.secret\\@api.example.com/path",
      "curl https://alice.secret\\;token@api.example.com/path",
      "curl https://alice.secret&#64;api.example.com/path",
      "curl https://alice.secret&#x40;api.example.com/path",
      "curl https://alice.secret&commat;api.example.com/path",
      "curl https://alice.secret＠api.example.com/path",
      "curl https://alice.secret:pw@corp@api.example.com/path",
    ];

    expect(
      collect(
        commands.map((command, index) =>
          step(`escaped-${index}`, { tool: "bash", input: { command } }),
        ),
      ),
    ).toEqual({ hosts: [], truncated: false });
  });

  test("drops percent-encoded userinfo", () => {
    const commands = [
      "curl https://alice.secret%40corp:pw@api.example.com/path",
      "curl https://alice.secret%3Apw%40api.example.com/path",
      'curl "https://alice.secret%2540api.example.com/"',
      "curl https://alice.secret:p%40ss@api.example.com/path",
    ];

    expect(
      collect(
        commands.map((command, index) =>
          step(`percent-${index}`, { tool: "bash", input: { command } }),
        ),
      ),
    ).toEqual({ hosts: [], truncated: false });
  });

  test("drops an authority holding a redaction marker or a length cut", () => {
    // Stored shapes: the secret redactor writes <redacted> over a secret inside a
    // host or userinfo, or over a key:value or key=value that runs through the
    // "@" and the host; a long tool input is cut with an ellipsis.
    const commands = [
      'curl "https://private.account<redacted>.example.com/path"',
      'curl "https://alice.secret:<redacted>"',
      'curl "https://alice.secret;token=<redacted>"',
      'curl "https://alice.secret,token=<redacted>"',
      "curl https://api.example.com<redacted>/path",
      `curl "https://alice.secret"':token=<redacted>'`,
      "curl https://alice:<redacted>@api.github.com/x",
      "curl https://<redacted>@api.github.com/x",
      "curl -sS https://api.github.co…",
      'curl "https://alice.secret;token=abcd…',
    ];

    expect(
      collect([
        ...commands.map((command, index) =>
          step(`cut-${index}`, { tool: "bash", input: { command } }),
        ),
        step("cut-fetch", {
          tool: "webfetch",
          input: { url: "https://private.account<redacted>.example.com/path" },
        }),
      ]),
    ).toEqual({ hosts: [], truncated: false });
  });

  test("drops a URL that a backslash-newline continuation touches", () => {
    const commands = [
      "curl https://alice.ops\\\n:plainpass@api.example.com/path",
      "curl https://alice.ops\\\n<redacted>.example.com/path",
      "curl https://alice.ops\\\r\n:plainpass@api.example.com/path",
      "curl https://api.exam\\\nple.com/path",
      "curl https://api.example.com\\\n/path",
      "curl https://api.example.com\\\n -o out",
      "curl \\\nhttps://api.example.com/path",
    ];

    expect(
      collect(
        commands.map((command, index) =>
          step(`continuation-${index}`, { tool: "bash", input: { command } }),
        ),
      ),
    ).toEqual({ hosts: [], truncated: false });
  });

  test("drops a URL that a Unicode or other non-word-splitting space touches", () => {
    // NBSP, Ogham, en quad, em, thin, hair, zero-width, line and paragraph
    // separators, narrow NBSP, math, ideographic, BOM, Mongolian vowel
    // separator, then vertical tab, form feed and carriage return.
    const spaces = [
      0xa0, 0x1680, 0x2000, 0x2003, 0x2009, 0x200a, 0x200b, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000,
      0xfeff, 0x180e, 0x0b, 0x0c, 0x0d,
    ].map((code) => String.fromCodePoint(code));
    const commands = spaces.flatMap((space) => [
      `curl https://alice.ops${space}:plainpass@api.example.com/path`,
      `curl https://alice.ops${space}:<redacted>@api.example.com/path`,
      `curl https://api.example.com${space}`,
    ]);

    expect(
      collect(
        commands.map((command, index) =>
          step(`unicode-space-${index}`, { tool: "bash", input: { command } }),
        ),
      ),
    ).toEqual({ hosts: [], truncated: false });
  });

  test("drops a quoted URL that ends at its host and may be joined to more", () => {
    const commands = [
      `node <<'JS'\nfetch("https://alice.ops" + ":plainpass@api.example.com/path")\nJS`,
      `node -e 'fetch("https://alice.ops" + ":plainpass@api.example.com/path")'`,
      "node -e 'fetch(`https://alice.ops` + `:plainpass@api.example.com/path`)'",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a template literal inside the command under test
      "node -e 'fetch(`https://alice.ops${sep}plainpass@api.example.com/path`)'",
      `python3 -c 'urlopen("https://alice.ops" ":plainpass@api.example.com/path")'`,
      `python3 -c 'requests.get("https://alice.ops" + ":plainpass@api.example.com/path")'`,
      `python3 -c 'requests.get(f"https://alice.ops{sep}plainpass@api.example.com/path")'`,
      `python3 -c 'requests.get("https://alice.ops%s" % ":plainpass@api.example.com/path")'`,
      `php -r 'fetch("https://alice.ops" . ":plainpass@api.example.com/path");'`,
      `lua -e 'fetch("https://alice.ops" .. ":plainpass@api.example.com/path")'`,
      `psql -c "select fetch('https://alice.ops' || ':plainpass@api.example.com/path')"`,
      `cc -x c - <<'C'\nfetch("https://alice.ops" ":plainpass@api.example.com/path");\nC`,
    ];

    expect(
      collect(
        commands.map((command, index) =>
          step(`concatenated-${index}`, { tool: "bash", input: { command } }),
        ),
      ),
    ).toEqual({ hosts: [], truncated: false });
  });

  test("reads a command array element as a bare argument only when it is exactly a URL", () => {
    const arrays = [
      ["node", "-e", 'fetch("https://alice.ops" + ":plainpass@api.example.com/path")'],
      ["curl", "https://alice.ops :plainpass@api.example.com/path"],
      ["curl", `https://alice.ops${String.fromCodePoint(0xa0)}:plainpass@api.example.com/path`],
      ["curl", "--url=https://bare.example.com"],
      ["bash", "-lc", "curl https://bare.example.com"],
      ["curl", "https://api.example.com"],
      ["curl", "https://api.example.com/path"],
      ["bash", "-lc", "curl https://api.example.com/path"],
    ];

    expect(
      collect(
        arrays.map((command, index) =>
          step(`array-${index}`, { tool: "bash", input: { command } }),
        ),
      ),
    ).toEqual({
      hosts: [{ host: "api.example.com", count: 3 }],
      truncated: false,
    });
  });

  test("never shows userinfo from what the secret redactor stores", () => {
    // Recorded 2026-12-07 from createSecretRedactor in backend/src/secrets/redact.ts.
    const storedCommands = [
      "curl https://alice.ops:<redacted>@api.example.com/path",
      'curl "https://alice.ops:<redacted>@api.example.com/path"',
      "curl 'https://alice.ops:<redacted>@api.example.com/path'",
      `node -e 'fetch("https://alice.ops:<redacted>@api.example.com/path")'`,
      "curl https://alice.secret:<redacted>",
      'curl "https://alice.secret:<redacted>"',
      "curl 'https://alice.secret:<redacted>'",
      `node -e 'fetch("https://alice.secret:<redacted>")'`,
      "curl https://token:<redacted>",
      'curl "https://token:<redacted>"',
      "curl 'https://token:<redacted>'",
      `node -e 'fetch("https://token:<redacted>")'`,
      "curl https://alice.ops;token=<redacted>",
      'curl "https://alice.ops;token=<redacted>"',
      "curl 'https://alice.ops;token=<redacted>'",
      `node -e 'fetch("https://alice.ops;token=<redacted>")'`,
      "curl https://alice.ops,password=<redacted>",
      'curl "https://alice.ops,password=<redacted>"',
      "curl 'https://alice.ops,password=<redacted>'",
      `node -e 'fetch("https://alice.ops,password=<redacted>")'`,
      "curl https://x-access-token:<redacted>",
      'curl "https://x-access-token:<redacted>"',
      "curl 'https://x-access-token:<redacted>'",
      `node -e 'fetch("https://x-access-token:<redacted>")'`,
      "curl https://<redacted>@api.example.com/org/repo",
      'curl "https://<redacted>@api.example.com/org/repo"',
      "curl 'https://<redacted>@api.example.com/org/repo'",
      `node -e 'fetch("https://<redacted>@api.example.com/org/repo")'`,
      "curl https://alice.ops:<redacted>@api.example.com/v1",
      'curl "https://alice.ops:<redacted>@api.example.com/v1"',
      "curl 'https://alice.ops:<redacted>@api.example.com/v1'",
      `node -e 'fetch("https://alice.ops:<redacted>@api.example.com/v1")'`,
      "curl https://<redacted>:<redacted>@api.example.com/bucket",
      'curl "https://<redacted>:<redacted>@api.example.com/bucket"',
      "curl 'https://<redacted>:<redacted>@api.example.com/bucket'",
      `node -e 'fetch("https://<redacted>:<redacted>@api.example.com/bucket")'`,
      "curl https://alice.ops:<redacted>@api.example.com/x",
      'curl "https://alice.ops:<redacted>@api.example.com/x"',
      "curl 'https://alice.ops:<redacted>@api.example.com/x'",
      `node -e 'fetch("https://alice.ops:<redacted>@api.example.com/x")'`,
      "curl https://alice.ops:<redacted>@api.example.com/x",
      'curl "https://alice.ops:<redacted>@api.example.com/x"',
      "curl 'https://alice.ops:<redacted>@api.example.com/x'",
      `node -e 'fetch("https://alice.ops:<redacted>@api.example.com/x")'`,
      "curl https://private.<redacted>.example.com/path",
      'curl "https://private.<redacted>.example.com/path"',
      "curl 'https://private.<redacted>.example.com/path'",
      `node -e 'fetch("https://private.<redacted>.example.com/path")'`,
      "curl https://alice.ops@private.<redacted>.example.com/path",
      'curl "https://alice.ops@private.<redacted>.example.com/path"',
      "curl 'https://alice.ops@private.<redacted>.example.com/path'",
      `node -e 'fetch("https://alice.ops@private.<redacted>.example.com/path")'`,
      // Userinfo with nothing to redact still drops the URL.
      "curl https://alice.ops:plainpass@api.example.com/path",
      'curl "https://alice.ops:plainpass@api.example.com/path"',
      "curl 'https://alice.ops:plainpass@api.example.com/path'",
      `node -e 'fetch("https://alice.ops:plainpass@api.example.com/path")'`,
      // No userinfo, so this host must show.
      "curl https://api.example.com/path",
      'curl "https://api.example.com/path"',
      "curl 'https://api.example.com/path'",
      `node -e 'fetch("https://api.example.com/path")'`,
    ];
    const storedFetchUrls = [
      "https://alice.ops:<redacted>@api.example.com/path",
      "https://alice.secret:<redacted>",
      "https://token:<redacted>",
      "https://alice.ops;token=<redacted>",
      "https://alice.ops,password=<redacted>",
      "https://x-access-token:<redacted>",
      "https://<redacted>@api.example.com/org/repo",
      "https://alice.ops:<redacted>@api.example.com/v1",
      "https://<redacted>:<redacted>@api.example.com/bucket",
      "https://alice.ops:<redacted>@api.example.com/x",
      "https://alice.ops:<redacted>@api.example.com/x",
      "https://private.<redacted>.example.com/path",
      "https://alice.ops@private.<redacted>.example.com/path",
      // Userinfo with nothing to redact still drops the URL.
      "https://alice.ops:plainpass@api.example.com/path",
      // No userinfo, so this host must show.
      "https://api.example.com/path",
    ];
    const steps = [
      ...storedCommands.map((command, index) =>
        step(`redactor-command-${index}`, { tool: "bash", input: { command } }),
      ),
      ...storedFetchUrls.map((url, index) =>
        step(`redactor-fetch-${index}`, { tool: "webfetch", input: { url } }),
      ),
    ];

    expect(collect(steps).hosts.map((entry) => entry.host)).toEqual(["api.example.com"]);
  });

  test("reads punycode, uppercase, ported, IPv6 and repeated hosts; drops raw Unicode and quoted bare ones", () => {
    expect(
      collect([
        step("idn-command", {
          tool: "bash",
          input: { command: "curl https://Bücher.example.org/a" },
        }),
        step("idn-fetch", { tool: "webfetch", input: { url: "https://bücher.example.org/b" } }),
        step("punycode", {
          tool: "bash",
          input: { command: "wget https://xn--bcher-kva.example.org" },
        }),
        step("ported", {
          tool: "bash",
          input: { command: 'curl "HTTPS://API.Example.com:8443/a" http://api.example.com:80/b' },
        }),
        step("ported-fetch", {
          tool: "webfetch",
          input: { url: "https://api.example.com:8443/c" },
        }),
        step("ipv6-port", {
          tool: "bash",
          input: { command: "curl https://[2606:4700::1111]:443/dns" },
        }),
        step("quoted-origin", {
          tool: "bash",
          input: { command: `node -e 'fetch("https://quoted.example.com")'` },
        }),
        step("shell-quoted-origin", {
          tool: "bash",
          input: { command: 'curl -sI "https://quoted.example.com" -o /dev/null' },
        }),
        step("repeated", {
          tool: "bash",
          input: {
            command:
              "curl https://dup.example.com/a 'https://DUP.example.com' https://dup.example.com.)",
          },
        }),
      ]),
    ).toEqual({
      hosts: [
        { host: "api.example.com", count: 2 },
        { host: "xn--bcher-kva.example.org", count: 2 },
        { host: "[2606:4700::1111]", count: 1 },
        { host: "dup.example.com", count: 1 },
      ],
      truncated: false,
    });
  });

  test("drops a quoted URL that ends at its host, in JSON or code", () => {
    expect(
      collect([
        step("json-body", {
          tool: "bash",
          input: {
            command: `curl -d '{"callback":"https://hooks.example.com","email":"jane@corp.example.org"}' https://api.example.com/x`,
          },
        }),
        step("code-options", {
          tool: "bash",
          input: {
            command: `node -e 'fetch("https://hooks.example.com",{headers:{from:"jane@corp.example.org"}})'`,
          },
        }),
        step("json-last-field", {
          tool: "bash",
          input: {
            command: `curl -d '{"callback":"https://hooks.example.com"}' https://api.example.com/x`,
          },
        }),
      ]),
    ).toEqual({
      hosts: [{ host: "api.example.com", count: 2 }],
      truncated: false,
    });
  });

  test("takes no host from a curl credential, header, cookie or body argument", () => {
    const commands = [
      "curl --user 'alice:https://password.marker/' https://api.example.com/path",
      "curl -u 'alice:https://password.marker/' https://api.example.com/path",
      "curl -u https://password.marker/ https://api.example.com/path",
      "curl -uhttps://password.marker/ https://api.example.com/path",
      "curl -sSu https://password.marker/ https://api.example.com/path",
      "curl --proxy-user 'bob:https://proxy-password.marker/' https://api.example.com/path",
      "curl -U https://proxy-password.marker/ https://api.example.com/path",
      "curl -H 'Authorization: Bearer https://token.marker/' https://api.example.com/path",
      "curl --header 'Cookie: session=https://cookie.marker/' https://api.example.com/path",
      "curl -H https://header.marker/ https://api.example.com/path",
      "curl --proxy-header 'Proxy-Authorization: Basic https://proxy-token.marker/' https://api.example.com/path",
      "curl -b https://cookie.marker/ https://api.example.com/path",
      "curl --oauth2-bearer https://bearer.marker/ https://api.example.com/path",
      "curl -E 'client.pem:https://cert-password.marker/' https://api.example.com/path",
      `curl -d '{"user":"alice","password":"https://password.marker/"}' https://api.example.com/path`,
      "curl --data-raw 'password=https://password.marker/' https://api.example.com/path",
      "curl --data-urlencode 'password=https://password.marker/' https://api.example.com/path",
      `curl --json '{"password":"https://password.marker/"}' https://api.example.com/path`,
      "curl -F 'password=https://password.marker/' https://api.example.com/path",
      "curl -d https://body.marker/ https://api.example.com/path",
      "curl https://alice:password@userinfo.marker/ https://api.example.com/path",
      "curl --expand-user https://password.marker/ https://api.example.com/path",
    ];

    expect(
      collect(
        commands.map((command, index) =>
          step(`curl-secret-${index}`, { tool: "bash", input: { command } }),
        ),
      ),
    ).toEqual({
      hosts: [{ host: "api.example.com", count: commands.length }],
      truncated: false,
    });
  });

  test("takes no host from a wget password, user, header, body or execute argument", () => {
    const commands = [
      "wget --password=https://password.marker/ https://api.example.com/path",
      "wget --password https://password.marker/ https://api.example.com/path",
      "wget --http-password 'https://password.marker/' https://api.example.com/path",
      "wget --http-passwd https://password.marker/ https://api.example.com/path",
      "wget --http-passwo https://password.marker/ https://api.example.com/path",
      "wget --proxy-password=https://proxy-password.marker/ https://api.example.com/path",
      "wget --user https://user.marker/ --ask-password https://api.example.com/path",
      "wget --header='Authorization: Bearer https://token.marker/' https://api.example.com/path",
      "wget --header 'Cookie: session=https://cookie.marker/' https://api.example.com/path",
      "wget --post-data 'password=https://password.marker/' https://api.example.com/path",
      "wget -qO- --password https://password.marker/ https://api.example.com/path",
      "wget -e https_proxy=https://proxy.marker/ https://api.example.com/path",
    ];

    expect(
      collect(
        commands.map((command, index) =>
          step(`wget-secret-${index}`, { tool: "bash", input: { command } }),
        ),
      ),
    ).toEqual({
      hosts: [{ host: "api.example.com", count: commands.length }],
      truncated: false,
    });
  });

  test("takes no host from a credential inside a nested shell, a command array or a heredoc", () => {
    const commands: (string | string[])[] = [
      `bash -lc "curl -u 'alice:https://password.marker/' https://api.example.com/path"`,
      `sh -c 'curl -H "Authorization: Bearer https://token.marker/" https://api.example.com/path'`,
      `ssh build "bash -c 'curl --oauth2-bearer https://bearer.marker/ https://api.example.com/path'"`,
      ["curl", "--user", "https://password.marker/", "https://api.example.com/path"],
      ["curl", "-H", "Authorization: Bearer https://token.marker/", "https://api.example.com/path"],
      ["bash", "-lc", "curl -u 'alice:https://password.marker/' https://api.example.com/path"],
      "bash <<'EOF'\ncurl -u alice:https://password.marker/ https://api.example.com/path\nEOF",
      "sudo -E curl -u https://password.marker/ https://api.example.com/path",
    ];

    expect(
      collect(
        commands.map((command, index) =>
          step(`nested-secret-${index}`, { tool: "bash", input: { command } }),
        ),
      ),
    ).toEqual({
      hosts: [{ host: "api.example.com", count: commands.length }],
      truncated: false,
    });
  });

  test("reads only the URL argument of an HTTP client call", () => {
    const commands = [
      `python3 -c 'requests.get("https://api.example.com/path", auth=("alice", "https://password.marker/"))'`,
      `python3 -c 'requests.post("https://api.example.com/path", data={"password": "https://password.marker/"})'`,
      `node -e 'fetch("https://api.example.com/path", {headers: {Authorization: "Bearer https://token.marker/"}})'`,
      `node -e 'axios.post("https://api.example.com/path", {password: "https://password.marker/"})'`,
      `node -e 'fetch(url, {headers: {Cookie: "session=https://cookie.marker/"}})'`,
    ];

    expect(
      collect(
        commands.map((command, index) =>
          step(`client-secret-${index}`, { tool: "bash", input: { command } }),
        ),
      ),
    ).toEqual({
      hosts: [{ host: "api.example.com", count: 4 }],
      truncated: false,
    });
  });

  test("takes no host from a network command written inside another one's option value", () => {
    const commands = [
      "curl -H 'X-Note: curl https://planted.marker/path' https://api.example.com/path",
      `curl -d 'fetch("https://planted.marker/path")' https://api.example.com/path`,
      "wget --header 'X-Note: wget https://planted.marker/path' https://api.example.com/path",
      `bash -c 'curl -d "fetch("https://planted.marker/path")" https://api.example.com/path'`,
    ];

    expect(
      collect(
        commands.map((command, index) =>
          step(`planted-${index}`, { tool: "bash", input: { command } }),
        ),
      ),
    ).toEqual({
      hosts: [{ host: "api.example.com", count: commands.length }],
      truncated: false,
    });
  });

  test("ends a $'...' string at a NUL, as bash does", () => {
    const commands = [
      String.raw`curl $'--user\0 ignored' https://password.marker/ https://api.example.com/path`,
      String.raw`curl $'-u\x00x' https://password.marker/ https://api.example.com/path`,
      String.raw`curl $'--user\c@' https://password.marker/ https://api.example.com/path`,
      String.raw`curl $'--user\u0000' https://password.marker/ https://api.example.com/path`,
    ];

    expect(
      collect(
        commands.map((command, index) =>
          step(`nul-${index}`, { tool: "bash", input: { command } }),
        ),
      ),
    ).toEqual({
      hosts: [{ host: "api.example.com", count: commands.length }],
      truncated: false,
    });
  });

  test("reads no host from data: another command's arguments, a printed heredoc or a request body", () => {
    const data = [
      `git log --grep 'curl --header "semi;colon" https://fake.marker/path'`,
      "echo 'cur''l' https://quoted.marker/path",
      "echo 'curl https://printed.marker/path'",
      "cat <<'EOF'\ncurl https://printed.marker/path\nEOF",
      "gh pr create --body-file - <<'EOF'\nRun curl https://doc.marker/path to check.\nEOF",
      `printf '%s\\n' 'fetch("https://printed.marker/path")'`,
      `cat <<'EOF' > out.json\n{"ip": "$(curl -s https://literal.marker/ip)"}\nEOF`,
      `bash deploy.sh 'curl --header "semi;colon" https://fake.marker/path'`,
      `python3 tool.py 'requests.get("https://fake.marker/path")'`,
      "bash deploy.sh <<'EOF'\ncurl https://fake.marker/path\nEOF",
      "bash -c 'cat > notes.txt' <<'EOF'\ncurl https://fake.marker/path\nEOF",
      "echo 'curl https://fake.marker/path' | bash deploy.sh",
    ];
    const bodies = [
      `curl --data @- https://api.example.com/path <<'EOF'\ncurl --header "semi;colon" https://password.marker/path\nEOF`,
      "cat <<'EOF' | curl --data @- https://api.example.com/path\ncurl https://password.marker/path\nEOF",
      "curl --data @- https://api.example.com/path <<< 'curl https://password.marker/path'",
      "cat <<'EOF' | tee log.txt | curl --data @- https://api.example.com/path\ncurl https://password.marker/path\nEOF",
    ];

    expect(
      collect(
        [...data, ...bodies].map((command, index) =>
          step(`data-${index}`, { tool: "bash", input: { command } }),
        ),
      ),
    ).toEqual({
      hosts: [{ host: "api.example.com", count: bodies.length }],
      truncated: false,
    });
  });

  test("reads what a shell or an interpreter runs, given to it or piped in", () => {
    const commands = [
      "echo 'curl https://piped.example.com/path' | bash",
      "cat <<'EOF' | sh\ncurl https://piped.example.com/path\nEOF",
      "cat <<'EOF' | tee log.txt | bash\ncurl https://piped.example.com/path\nEOF",
      "docker exec web sh -c 'curl https://container.example.com/path'",
      "ssh build 'curl https://remote.example.com/path'",
      "runuser -l app -c 'curl https://remote.example.com/path'",
      `python3 - <<'EOF'\nimport requests\nrequests.get("https://code.example.com/path")\nEOF`,
      `echo 'fetch("https://code.example.com/path")' | node`,
      `cat <<EOF > out.json\n{"ip": "$(curl -s https://expanded.example.com/ip)"}\nEOF`,
      `curl --data @- https://api.example.com/path <<EOF\n{"token": "$(curl -s https://expanded.example.com/token)"}\nEOF`,
      "bash -o pipefail -c 'curl https://options.example.com/path'",
      "bash -s -- --verbose <<'EOF'\ncurl https://options.example.com/path\nEOF",
      `python3 -E -c 'requests.get("https://options.example.com/path")'`,
      `node -r dotenv/config -e 'fetch("https://options.example.com/path")'`,
      `deno eval 'fetch("https://options.example.com/path")'`,
      `ssh build python3 -c 'requests.get("https://options.example.com/path")'`,
      "sudo -u deploy bash <<'EOF'\ncurl https://options.example.com/path\nEOF",
    ];

    expect(
      collect(
        commands.map((command, index) =>
          step(`runs-${index}`, { tool: "bash", input: { command } }),
        ),
      ),
    ).toEqual({
      hosts: [
        { host: "options.example.com", count: 7 },
        { host: "piped.example.com", count: 3 },
        { host: "code.example.com", count: 2 },
        { host: "expanded.example.com", count: 2 },
        { host: "remote.example.com", count: 2 },
        { host: "api.example.com", count: 1 },
        { host: "container.example.com", count: 1 },
      ],
      truncated: false,
    });
  });

  test("reads a script that cat or tee writes as the program it is written for", () => {
    const scripts = [
      "cat > /tmp/fetch.sh <<'EOF'\ncurl -s https://api.example.com/path\nEOF\nbash /tmp/fetch.sh",
      `cat <<'EOF' > /tmp/fetch.py\nimport requests\nrequests.get("https://api.example.com/path")\nEOF\npython3 /tmp/fetch.py`,
      `cat >> fetch.mjs <<'EOF'\nawait fetch("https://api.example.com/path");\nEOF`,
      "tee -a /tmp/run.sh >/dev/null <<'EOF'\ncurl -fsS https://api.example.com/path\nEOF",
      "cat > /usr/local/bin/fetch <<'EOF'\n#!/usr/bin/env bash\ncurl https://api.example.com/path\nEOF",
      `cat > /usr/local/bin/fetch <<'EOF'\n#!/usr/bin/env -S python3 -u\nimport urllib.request\nurllib.request.urlopen("https://api.example.com/path")\nEOF`,
      "cat - > fetch.sh <<< 'curl https://api.example.com/path'",
      "cat > /tmp/fetch.sh <<'EOF'\ncurl --user 'alice:https://password.marker/' https://api.example.com/path\nEOF",
    ];
    const data = [
      "cat > notes.md <<'EOF'\ncurl https://doc.marker/path\nEOF",
      "cat header.sh > out.sh <<'EOF'\ncurl https://unread.marker/path\nEOF",
      "cat 2> errors.sh <<'EOF'\ncurl https://printed.marker/path\nEOF",
      "cat > /usr/local/bin/report <<'EOF'\n#!/usr/bin/awk -f\ncurl https://awk.marker/path\nEOF",
      "curl --data @- https://api.example.com/path > out.sh <<'EOF'\ncurl https://password.marker/path\nEOF",
    ];

    expect(
      collect(
        [...scripts, ...data].map((command, index) =>
          step(`script-${index}`, { tool: "bash", input: { command } }),
        ),
      ),
    ).toEqual({
      hosts: [{ host: "api.example.com", count: scripts.length + 1 }],
      truncated: false,
    });
  });

  test("takes the URL after a method only for requests.request and httpx.request", () => {
    const commands = [
      `python3 -c 'requests.post("POST", "https://body.marker/path")'`,
      `python3 -c 'requests.post("POST",\n "https://body.marker/path")'`,
      `python3 -c 'httpx.request("POST", "https://httpx-request.example.com/path")'`,
    ];

    expect(
      collect(
        commands.map((command, index) =>
          step(`method-${index}`, { tool: "bash", input: { command } }),
        ),
      ),
    ).toEqual({
      hosts: [{ host: "httpx-request.example.com", count: 1 }],
      truncated: false,
    });
  });

  test("reads a client call's URL only on the line of its opening parenthesis", () => {
    expect(
      collect([
        step("comment", {
          tool: "bash",
          input: { command: `node -e '/* fetch(\n "https://comment.marker/") */'` },
        }),
      ]),
    ).toEqual({ hosts: [], truncated: false });
  });

  test("reads no client call written inside a code comment or string literal", () => {
    const hidden = [
      `node -e '// fetch("https://comment.marker/path")'`,
      `node -e '/* fetch("https://comment.marker/path") */'`,
      `python3 -c '# requests.get("https://comment.marker/path")'`,
      `python3 - <<'EOF'\n# requests.get("https://comment.marker/path")\nprint(1)\nEOF`,
    ];
    const beside = [
      'node -e \'fetch("https://api.example.com/path", {body: "fetch(`https://password.marker/`)"})\'',
      `python3 - <<'EOF'\n"""\nUsage: requests.get("https://doc.marker/path")\n"""\nrequests.get("https://api.example.com/path")\nEOF`,
      'node -e \'console.log(`fetch("https://doc.marker/path")`); fetch("https://api.example.com/path")\'',
      `python3 - <<'EOF'\nx = 1 # it's fine\nrequests.get("https://api.example.com/path")\nEOF`,
      `node - <<'EOF'\n// don't retry\nfetch("https://api.example.com/path") // first try\nEOF`,
      `node -e 'const n = 4 / 2; fetch("https://api.example.com/path#top")'`,
    ];

    expect(
      collect(
        [...hidden, ...beside].map((command, index) =>
          step(`code-literal-${index}`, { tool: "bash", input: { command } }),
        ),
      ),
    ).toEqual({
      hosts: [{ host: "api.example.com", count: beside.length }],
      truncated: false,
    });
  });

  test("takes no URL from a curl or wget line that only prints its help or version", () => {
    const printOnly = [
      "curl --help https://help.marker/path",
      "curl -h https://help.marker/path",
      "curl https://help.marker/path -V",
      "curl -sM https://help.marker/path",
      "wget -V https://help.marker/path",
      "wget https://help.marker/path --help",
    ];
    const fetches = [
      "curl -H 'X-Mode: h' https://api.example.com/path",
      "curl -oh https://api.example.com/path",
    ];

    expect(
      collect(
        [...printOnly, ...fetches].map((command, index) =>
          step(`print-only-${index}`, { tool: "bash", input: { command } }),
        ),
      ),
    ).toEqual({
      hosts: [{ host: "api.example.com", count: fetches.length }],
      truncated: false,
    });
  });

  test("lists a URL only from a command part that names a network command, as before", () => {
    // None of these has a part, split at newlines, ;, & and |, whose text both
    // names a network command and holds the URL, so none lists a host.
    const commands = [
      String.raw`curl $'--user\0; ignored' https://password.marker/ https://api.example.com/path`,
      `node -r 'fet'"ch('https://option.marker/')" -e 'console.log(1)'`,
      `grep -e 'curl --header "semi;colon" https://pattern.marker/' /dev/null | bash`,
      `curl -H $(printf x #) ; curl --header "semi;colon" https://comment.marker/\n) https://api.example.com/path`,
      `bash -c 'echo a' bash -c 'curl --header "semi;colon" https://fake.marker/path'`,
      `printf '%s\n' 'curl --header "semi;colon" https://fake.marker/' | bash </dev/null`,
      `echo curl --header "semi;colon" https://mention.marker/path`,
    ];

    expect(
      collect(
        commands.map((command, index) =>
          step(`as-before-${index}`, { tool: "bash", input: { command } }),
        ),
      ),
    ).toEqual({ hosts: [], truncated: false });
  });

  test("reads a comment inside a command substitution as bash does", () => {
    // Bash ends the substitution at the second line's ")", so the first
    // line's curl is inside a comment.
    const command =
      "curl -H $(printf x #) ; curl https://comment.marker/\n) https://api.example.com/path";

    expect(collect([step("substitution-comment", { tool: "bash", input: { command } })])).toEqual({
      hosts: [],
      truncated: false,
    });
  });

  test("keeps the destination after option values, expansions and parentheses", () => {
    const commands: (string | string[])[] = [
      `python -W ignore <<'EOF'\nrequests.get("https://api.example.com/path")\nEOF`,
      `python -c'requests.get("https://api.example.com/path")'`,
      `node --eval='fetch("https://api.example.com/path")'`,
      "bash -c - 'curl https://api.example.com/path'",
      ["bash", "-c", "-", "curl https://api.example.com/path"],
      `pwsh -Command 'Invoke-WebRequest -Body @{ note = "{" } -Uri https://api.example.com/path'`,
      `pwsh -Command 'Invoke-WebRequest -Body ([string]"payload") -Uri https://api.example.com/path'`,
      "pwsh -Command 'Write-Output (Invoke-RestMethod https://api.example.com/path).name'",
      `pwsh -Command 'Invoke-RestMethod -Uri ("https://api.example.com/" + $path)'`,
      `pwsh -Command 'Invoke-RestMethod ("https://api.example.com/" + $path)'`,
      `pwsh -Command 'Invoke-RestMethod -Uri $("https://api.example.com/" + $path)'`,
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell parameter expansion under test
      "unset REVIEW_VALUE; echo ${REVIEW_VALUE:-$(curl https://api.example.com/path)}",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell parameter expansion under test
      "cat <<EOF\n${NOTE:-$(curl -s https://api.example.com/path)}\nEOF",
      "cat <<E\\\nOF\n$(curl https://api.example.com/path)\nEOF",
      String.raw`node -e $'fetch(\f"https://api.example.com/path")'`,
      "if (curl -sf https://api.example.com/path); then echo up; fi",
      "check() { curl -sf https://api.example.com/path; }",
    ];

    expect(
      collect(
        commands.map((command, index) =>
          step(`kept-${index}`, { tool: "bash", input: { command } }),
        ),
      ),
    ).toEqual({
      hosts: [{ host: "api.example.com", count: commands.length }],
      truncated: false,
    });
  });

  test("finds the URL after a substitution, a redirection or a separated PowerShell value", () => {
    const commands = [
      "curl -u $(printf '%s' alice) https://api.example.com/path",
      "curl -u `printf '%s' alice` https://api.example.com/path",
      "curl > /dev/null https://api.example.com/path",
      "curl 2>/dev/null -o out.html https://api.example.com/path",
      "pwsh -Command 'Invoke-WebRequest -Uri: https://api.example.com/path'",
      "pwsh -Command 'Invoke-WebRequest -Body: https://body.marker/ https://api.example.com/path'",
      String.raw`pwsh -Command "Invoke-WebRequest -Body '{\"message\": \"{\"}' -Uri https://api.example.com/path"`,
      `python3 -c 'requests.get("""https://api.example.com/path""")'`,
      `python3 -c 'requests.get(url="https://api.example.com/path")'`,
    ];

    expect(
      collect(
        commands.map((command, index) =>
          step(`found-${index}`, { tool: "bash", input: { command } }),
        ),
      ),
    ).toEqual({
      hosts: [{ host: "api.example.com", count: commands.length }],
      truncated: false,
    });
  });

  test("reads comments, $'...' strings and quoted command substitutions as the shell does", () => {
    const commands = [
      String.raw`curl -u $'alice\' https://password.marker/' https://api.example.com/path`,
      `curl $"-u" https://password.marker/ https://api.example.com/path`,
      "curl https://api.example.com/path # retry with https://comment.marker/ later",
      `curl https://api.example.com/path # was fetch("https://comment.marker/")`,
      "curl https://api.example.com/path a\\\\\n-u https://next-line.marker/",
      `curl -d "$(jq -n --arg text "deploy done https://body.marker/run" '{text: $text}')" https://api.example.com/path`,
      `curl -H "Authorization: Bearer $(cat "token file")" https://api.example.com/path`,
      'curl -H "X-Note: `echo "a https://header.marker/ b"`" https://api.example.com/path',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell parameter expansion under test
      "curl -u ${LOGIN:- https://password.marker/} https://api.example.com/path",
      String.raw`bash -c $'curl -s\x20-u https://password.marker/ https://api.example.com/path'`,
    ];
    const nested = [
      `curl -d "$(curl -s https://auth.example.com/token)" https://api.example.com/path`,
      'curl -d "`curl -s https://auth.example.com/token`" https://api.example.com/path',
    ];

    expect(
      collect(
        [...commands, ...nested].map((command, index) =>
          step(`shell-syntax-${index}`, { tool: "bash", input: { command } }),
        ),
      ),
    ).toEqual({
      hosts: [
        { host: "api.example.com", count: commands.length + nested.length },
        { host: "auth.example.com", count: nested.length },
      ],
      truncated: false,
    });
  });

  test("reads PowerShell's -Uri or first positional argument and no other parameter value", () => {
    const commands = [
      `pwsh -Command 'Invoke-RestMethod -Uri https://api.example.com/path -Headers @{ Authorization = "Bearer https://token.marker/" }'`,
      `pwsh -Command 'Invoke-RestMethod -Headers @{ Authorization = "https://token.marker/" } https://api.example.com/path'`,
      "pwsh -Command 'Invoke-WebRequest -Body https://body.marker/ -Uri:https://api.example.com/path'",
      "pwsh -Command 'Invoke-WebRequest -UseBasicParsing https://api.example.com/path -Proxy https://proxy.marker/'",
      `pwsh -Command 'Invoke-RestMethod -Body ("https://body.marker/" + $x) -Uri https://api.example.com/path'`,
    ];

    expect(
      collect(
        commands.map((command, index) =>
          step(`powershell-secret-${index}`, { tool: "bash", input: { command } }),
        ),
      ),
    ).toEqual({
      hosts: [{ host: "api.example.com", count: commands.length }],
      truncated: false,
    });
  });

  test("reads curl --url, operands after --, and the URL after requests.request's method", () => {
    expect(
      collect([
        step("url-option", {
          tool: "bash",
          input: { command: "curl --url https://url-option.example.com/path" },
        }),
        step("after-dashes", {
          tool: "bash",
          input: { command: "curl -sS -- https://after-dashes.example.com/path" },
        }),
        step("request-method", {
          tool: "bash",
          input: {
            command: `python3 -c 'requests.request("GET", "https://request-method.example.com/path")'`,
          },
        }),
        step("f-string", {
          tool: "bash",
          input: { command: `python3 -c 'requests.get(f"https://f-string.example.com/{path}")'` },
        }),
      ]),
    ).toEqual({
      hosts: [
        { host: "after-dashes.example.com", count: 1 },
        { host: "f-string.example.com", count: 1 },
        { host: "request-method.example.com", count: 1 },
        { host: "url-option.example.com", count: 1 },
      ],
      truncated: false,
    });
  });

  test("leaves out local hosts named behind userinfo or in another IPv4 spelling", () => {
    expect(
      collect(
        [
          'curl "http://admin:p;w@127.0.0.1:8080/"',
          "curl https://deploy@localhost:3000/health",
          'curl "http://u,x@10.0.0.5/"',
          "curl http://0x7f.1/",
          "curl http://2130706433/",
        ].map((command, index) => step(`local-${index}`, { tool: "bash", input: { command } })),
      ),
    ).toEqual({ hosts: [], truncated: false });
  });

  test("reads long hostile command text in linear time", () => {
    // Quadratic reading of the first word took about 20 s on this text, past the
    // test timeout. It is now also longer than the read limit, so only its start
    // is read and the result says so.
    const command = `curl ${"https://a".repeat(60_000)} https://${"a.".repeat(100_000)}<redacted> https://[${"0:".repeat(100_000)}`;
    expect(collect([step("hostile", { tool: "bash", input: { command } })])).toEqual({
      hosts: [],
      truncated: false,
      partlyRead: true,
    });
  });

  test("reads deeply nested substitutions and heredocs in linear time", () => {
    // Reading each nested level again doubled the work per level: 20 levels
    // took 4 s. Text nested past the reading bound is left unread instead, and
    // the two deep commands are also longer than the read limit.
    const substitutions = (depth: number, host: string) =>
      `${'x "$(a '.repeat(depth)}curl https://${host}/path${')"'.repeat(depth)}`;
    const heredocs = (depth: number, host: string) => {
      let command = `curl https://${host}/path`;
      for (let level = 0; level < depth; level += 1) {
        command = `bash <<E${level}\n${command}\nE${level}`;
      }
      return command;
    };
    const commands = [
      substitutions(3, "shallow.example.com"),
      heredocs(3, "shallow.example.com"),
      substitutions(20_000, "deep.example.com"),
      heredocs(20_000, "deep.example.com"),
    ];

    expect(
      collect(
        commands.map((command, index) =>
          step(`nested-${index}`, { tool: "bash", input: { command } }),
        ),
      ),
    ).toEqual({
      hosts: [{ host: "shallow.example.com", count: 2 }],
      truncated: false,
      partlyRead: true,
    });
  });

  test("reads heredoc bodies holding unclosed substitutions in linear time", () => {
    // Each unclosed $( was searched for its ) to the end of the whole text, not
    // of its body: 8,000 bodies took 4 s, so 20,000 passed the test timeout. The
    // text is now also longer than the read limit, so only its start is read.
    const command = `curl https://api.example.com/path\n${"cat <<E\n$( curl\nE\n".repeat(20_000)}`;

    expect(collect([step("unclosed", { tool: "bash", input: { command } })])).toEqual({
      hosts: [{ host: "api.example.com", count: 1 }],
      truncated: false,
      partlyRead: true,
    });
  });

  test("reads a word of many expansions in linear time", () => {
    // Each ${...} copied the substitutions the word held so far: 130,000 pairs
    // (1 MB) took about 14 s, past the test timeout. The text is now also longer
    // than the read limit, so only its start is read.
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell parameter expansion under test
    const expansions = "$(b)${c}".repeat(130_000);
    const command = `curl https://api.example.com/path\necho ${expansions}`;

    expect(collect([step("expansions", { tool: "bash", input: { command } })])).toEqual({
      hosts: [{ host: "api.example.com", count: 1 }],
      truncated: false,
      partlyRead: true,
    });
  });

  test("counts a host once per call and across separate calls", () => {
    expect(
      collect([
        step("first", {
          tool: "bash",
          input: {
            command:
              "curl https://repeat.example.com/a https://repeat.example.com/b https://other.example.com/x",
          },
        }),
        step("second", {
          tool: "webfetch",
          input: { url: "https://repeat.example.com/c" },
        }),
      ]),
    ).toEqual({
      hosts: [
        { host: "repeat.example.com", count: 2 },
        { host: "other.example.com", count: 1 },
      ],
      truncated: false,
    });
  });

  test("sorts equal counts by host after sorting larger counts first", () => {
    expect(
      collect([
        step("z", { tool: "webfetch", input: { url: "https://z.example.com/a" } }),
        step("b-1", { tool: "webfetch", input: { url: "https://b.example.com/a" } }),
        step("a", { tool: "webfetch", input: { url: "https://a.example.com/a" } }),
        step("b-2", { tool: "webfetch", input: { url: "https://b.example.com/b" } }),
      ]),
    ).toEqual({
      hosts: [
        { host: "b.example.com", count: 2 },
        { host: "a.example.com", count: 1 },
        { host: "z.example.com", count: 1 },
      ],
      truncated: false,
    });
  });

  test("caps the sorted list at 50 hosts and reports truncation", () => {
    const steps = Array.from({ length: 51 }, (_, index) =>
      step(`s-${index}`, {
        tool: "webfetch",
        input: { url: `https://host-${String(index + 1).padStart(2, "0")}.example.com/path` },
      }),
    );
    const result = collect(steps);

    expect(result.hosts).toHaveLength(50);
    expect(result.hosts[0]).toEqual({ host: "host-01.example.com", count: 1 });
    expect(result.hosts[49]).toEqual({ host: "host-50.example.com", count: 1 });
    expect(result.hosts).not.toContainEqual({ host: "host-51.example.com", count: 1 });
    expect(result.truncated).toBe(true);
  });

  test("ignores missing and odd tool input shapes", () => {
    expect(
      collect([
        step("null", null),
        step("broken-json", null, "{not json"),
        step("array-input", { tool: "webfetch", input: ["https://array.example.com"] }),
        step("number-url", { tool: "webfetch", input: { url: 42 } }),
        step("object-command", {
          tool: "bash",
          input: { command: { url: "https://object.example.com" } },
        }),
        step("missing-tool", { input: { url: "https://unnamed.example.com" } }),
      ]),
    ).toEqual({ hosts: [], truncated: false });
  });

  test("web search queries are not domains, but an explicit search URL is", () => {
    expect(
      collect([
        step("query", { tool: "web_search", input: { query: "status of query.example.com" } }),
        step("url", {
          tool: "websearch",
          input: { url: "https://search.example.com/results?q=private" },
        }),
      ]),
    ).toEqual({
      hosts: [{ host: "search.example.com", count: 1 }],
      truncated: false,
    });
  });

  test("reuses the parsed host set for unchanged step objects", () => {
    const cached = step("cached", {
      tool: "bash",
      input: { command: "curl https://cache.example.com/path" },
    });
    const parsed = spyOn(JSON, "parse");
    try {
      expect(collect([cached])).toEqual({
        hosts: [{ host: "cache.example.com", count: 1 }],
        truncated: false,
      });
      const firstPass = parsed.mock.calls.length;
      expect(firstPass).toBeGreaterThan(0);
      expect(collect([cached])).toEqual({
        hosts: [{ host: "cache.example.com", count: 1 }],
        truncated: false,
      });
      expect(parsed).toHaveBeenCalledTimes(firstPass);
    } finally {
      parsed.mockRestore();
    }
  });

  test("reuses earlier turn aggregates when only the last steps array changes", () => {
    let earlierIndexReads = 0;
    const earlierSteps = new Proxy(
      [
        step("earlier-1", {
          tool: "webfetch",
          input: { url: "https://earlier.example.com/one" },
        }),
        step("earlier-2", {
          tool: "webfetch",
          input: { url: "https://earlier.example.com/two" },
        }),
      ],
      {
        get(target, property, receiver) {
          if (typeof property === "string" && /^\d+$/u.test(property)) earlierIndexReads += 1;
          return Reflect.get(target, property, receiver);
        },
      },
    );
    const firstLastSteps = [
      step("last-1", { tool: "webfetch", input: { url: "https://last.example.com/one" } }),
    ];

    const originalMapIterator = Map.prototype[Symbol.iterator];
    const iteratedMaps: Map<unknown, unknown>[] = [];
    const mapIterator = spyOn(Map.prototype, Symbol.iterator).mockImplementation(function () {
      iteratedMaps.push(this);
      return originalMapIterator.call(this);
    });

    try {
      expect(threadOutbound([{ steps: earlierSteps }, { steps: firstLastSteps }])).toEqual({
        hosts: [
          { host: "earlier.example.com", count: 2 },
          { host: "last.example.com", count: 1 },
        ],
        truncated: false,
      });
      expect(earlierIndexReads).toBe(2);
      const earlierTurnMap = iteratedMaps[0];
      expect(earlierTurnMap).toBeDefined();
      iteratedMaps.length = 0;

      const changedLastSteps = [
        ...firstLastSteps,
        step("last-2", { tool: "webfetch", input: { url: "https://last.example.com/two" } }),
      ];
      expect(threadOutbound([{ steps: earlierSteps }, { steps: changedLastSteps }])).toEqual({
        hosts: [
          { host: "earlier.example.com", count: 2 },
          { host: "last.example.com", count: 2 },
        ],
        truncated: false,
      });
      expect(earlierIndexReads).toBe(2);
      expect(iteratedMaps).not.toContain(earlierTurnMap);
    } finally {
      mapIterator.mockRestore();
    }
  });

  test("returns the identical result for the identical turns array", () => {
    const turns = [
      {
        steps: [
          step("same-turns", {
            tool: "webfetch",
            input: { url: "https://same.example.com/path" },
          }),
        ],
      },
    ];

    const first = threadOutbound(turns);
    expect(threadOutbound(turns)).toBe(first);
  });

  test("returns the identical result for a new turns array with unchanged steps arrays", () => {
    const firstSteps = [
      step("same-steps-first", {
        tool: "webfetch",
        input: { url: "https://same-steps-first.example.com/path" },
      }),
    ];
    const lastSteps = [
      step("same-steps-last", {
        tool: "webfetch",
        input: { url: "https://same-steps-last.example.com/path" },
      }),
    ];
    const first = threadOutbound([{ steps: firstSteps }, { steps: lastSteps }]);
    const mapIterator = spyOn(Map.prototype, Symbol.iterator);
    const sort = spyOn(Array.prototype, "sort");
    let second: ReturnType<typeof threadOutbound>;
    try {
      second = threadOutbound([{ steps: firstSteps }, { steps: lastSteps }]);
      expect(mapIterator).toHaveBeenCalledTimes(0);
      expect(sort).toHaveBeenCalledTimes(0);
    } finally {
      mapIterator.mockRestore();
      sort.mockRestore();
    }
    expect(second).toBe(first);
  });

  test("matches a fresh full merge when the last turn changes and its host crosses another", () => {
    const earlier = [
      step("alpha-1", { tool: "webfetch", input: { url: "https://alpha.example.com/1" } }),
      step("alpha-2", { tool: "webfetch", input: { url: "https://alpha.example.com/2" } }),
    ];
    const firstLast = [
      step("beta-1", { tool: "webfetch", input: { url: "https://beta.example.com/1" } }),
    ];
    threadOutbound([{ steps: earlier }, { steps: firstLast }]);

    const changedLast = [
      ...firstLast,
      step("beta-2", { tool: "webfetch", input: { url: "https://beta.example.com/2" } }),
      step("beta-3", { tool: "webfetch", input: { url: "https://beta.example.com/3" } }),
    ];
    const incremental = threadOutbound([{ steps: earlier }, { steps: changedLast }]);
    expect(incremental).toEqual({
      hosts: [
        { host: "beta.example.com", count: 3 },
        { host: "alpha.example.com", count: 2 },
      ],
      truncated: false,
    });
    expect(incremental).toEqual(
      threadOutbound([{ steps: [...earlier] }, { steps: [...changedLast] }]),
    );
  });

  test("matches a fresh full merge when a turn is appended without re-merging earlier turns", () => {
    const earlier = [
      step("append-earlier", {
        tool: "webfetch",
        input: { url: "https://earlier-append.example.com/1" },
      }),
    ];
    const firstLast = [
      step("append-middle", {
        tool: "webfetch",
        input: { url: "https://middle-append.example.com/1" },
      }),
    ];
    const originalMapIterator = Map.prototype[Symbol.iterator];
    const iteratedMaps: Map<unknown, unknown>[] = [];
    const mapIterator = spyOn(Map.prototype, Symbol.iterator).mockImplementation(function () {
      iteratedMaps.push(this);
      return originalMapIterator.call(this);
    });

    const appendedLast = [
      step("append-last", {
        tool: "webfetch",
        input: { url: "https://last-append.example.com/1" },
      }),
    ];
    let incremental: ReturnType<typeof threadOutbound>;
    try {
      threadOutbound([{ steps: earlier }, { steps: firstLast }]);
      const earlierTurnMap = iteratedMaps[0];
      expect(earlierTurnMap).toBeDefined();
      iteratedMaps.length = 0;

      incremental = threadOutbound([
        { steps: earlier },
        { steps: firstLast },
        { steps: appendedLast },
      ]);
      expect(incremental).toEqual({
        hosts: [
          { host: "earlier-append.example.com", count: 1 },
          { host: "last-append.example.com", count: 1 },
          { host: "middle-append.example.com", count: 1 },
        ],
        truncated: false,
      });
      expect(iteratedMaps).not.toContain(earlierTurnMap);
    } finally {
      mapIterator.mockRestore();
    }
    expect(incremental).toEqual(
      threadOutbound([
        { steps: [...earlier] },
        { steps: [...firstLast] },
        { steps: [...appendedLast] },
      ]),
    );
  });

  test("falls back to a full merge when an earlier turn's steps are replaced", () => {
    const firstEarlier = [
      step("old-earlier", { tool: "webfetch", input: { url: "https://old.example.com/1" } }),
    ];
    const last = [
      step("stable-last", { tool: "webfetch", input: { url: "https://stable.example.com/1" } }),
    ];
    threadOutbound([{ steps: firstEarlier }, { steps: last }]);

    const replacedEarlier = [
      step("new-earlier", { tool: "webfetch", input: { url: "https://new.example.com/1" } }),
    ];
    const fallback = threadOutbound([{ steps: replacedEarlier }, { steps: last }]);
    expect(fallback).toEqual({
      hosts: [
        { host: "new.example.com", count: 1 },
        { host: "stable.example.com", count: 1 },
      ],
      truncated: false,
    });
    expect(fallback).toEqual(
      threadOutbound([{ steps: [...replacedEarlier] }, { steps: [...last] }]),
    );
  });

  test("falls back to a full merge when a turn is removed", () => {
    const first = [
      step("remove-first", { tool: "webfetch", input: { url: "https://first.example.com/1" } }),
    ];
    const keptLast = [
      step("remove-kept", { tool: "webfetch", input: { url: "https://kept.example.com/1" } }),
    ];
    const removed = [
      step("remove-last", { tool: "webfetch", input: { url: "https://removed.example.com/1" } }),
    ];
    threadOutbound([{ steps: first }, { steps: keptLast }, { steps: removed }]);

    const fallback = threadOutbound([{ steps: first }, { steps: keptLast }]);
    expect(fallback).toEqual({
      hosts: [
        { host: "first.example.com", count: 1 },
        { host: "kept.example.com", count: 1 },
      ],
      truncated: false,
    });
    expect(fallback).toEqual(threadOutbound([{ steps: [...first] }, { steps: [...keptLast] }]));
  });

  test("invalidates a cached host set when the same step object's code_json changes", () => {
    type MutableApiStep = { -readonly [Key in keyof ApiStep]: ApiStep[Key] };
    const changed = step("changed", {
      tool: "webfetch",
      input: { url: "https://before.example.com/path" },
    }) as MutableApiStep;

    expect(collect([changed])).toEqual({
      hosts: [{ host: "before.example.com", count: 1 }],
      truncated: false,
    });
    changed.code_json = JSON.stringify({
      tool: "webfetch",
      input: { url: "https://after.example.com/other" },
    });
    expect(collect([changed])).toEqual({
      hosts: [{ host: "after.example.com", count: 1 }],
      truncated: false,
    });
  });
});

describe("threadOutbound on commands longer than the read limit", () => {
  const bash = (id: string, command: string) => step(id, { tool: "bash", input: { command } });

  test("lists a URL before the limit and says the call was read only in part", () => {
    const command = `curl https://early.example.com/path\necho ${"x".repeat(MAX_COMMAND_READ_CHARS)}`;
    expect(collect([bash("long-early", command)])).toEqual({
      hosts: [{ host: "early.example.com", count: 1 }],
      truncated: false,
      partlyRead: true,
    });
  });

  test("does not list a URL after the limit", () => {
    const command = `echo ${"x".repeat(MAX_COMMAND_READ_CHARS)}\ncurl https://late.example.com/path`;
    expect(collect([bash("long-late", command)])).toEqual({
      hosts: [],
      truncated: false,
      partlyRead: true,
    });
  });

  test("does not list a URL whose host the limit cuts", () => {
    const head = "echo \ncurl https://cut.exa";
    const command = `echo ${"x".repeat(MAX_COMMAND_READ_CHARS - head.length)}\ncurl https://cut.example.com/path`;
    expect(command.slice(0, MAX_COMMAND_READ_CHARS).endsWith("https://cut.exa")).toBe(true);
    expect(collect([bash("long-cut", command)])).toEqual({
      hosts: [],
      truncated: false,
      partlyRead: true,
    });
  });

  test("reads an 8 MB nested command without stalling the page", () => {
    const depth = 2_666_666;
    const command = `echo ${"$(".repeat(depth)}curl https://api.example.com/path${")".repeat(depth)}`;
    const started = performance.now();
    const result = collect([bash("long-nested", command)]);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(result.partlyRead).toBe(true);
  });
});
