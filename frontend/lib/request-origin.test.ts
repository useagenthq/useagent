import { describe, expect, test } from "bun:test";
import { requestOrigin } from "./request-origin";

describe("requestOrigin", () => {
  test("uses the address the visitor reached through the proxy", () => {
    const headers = new Headers({
      host: "127.0.0.1:3400",
      "x-forwarded-host": "app.example.com",
      "x-forwarded-proto": "https",
    });
    expect(requestOrigin(headers)?.href).toBe("https://app.example.com/");
  });

  test("takes the first entry a chain of proxies appended", () => {
    const headers = new Headers({
      "x-forwarded-host": "app.example.com, edge.internal",
      "x-forwarded-proto": "https,http",
    });
    expect(requestOrigin(headers)?.href).toBe("https://app.example.com/");
  });

  test("falls back to Host and keeps plain http for local installs", () => {
    expect(requestOrigin(new Headers({ host: "localhost:3400", "x-forwarded-proto": "http" }))?.href).toBe(
      "http://localhost:3400/",
    );
    expect(requestOrigin(new Headers({ host: "app.example.com" }))?.href).toBe("https://app.example.com/");
  });

  test("never builds a non-web scheme and gives up on a missing or broken host", () => {
    expect(
      requestOrigin(new Headers({ host: "app.example.com", "x-forwarded-proto": "javascript" }))?.protocol,
    ).toBe("https:");
    expect(requestOrigin(new Headers())).toBeNull();
    expect(requestOrigin(new Headers({ host: "exa mple.com" }))).toBeNull();
  });
});
