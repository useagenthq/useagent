import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { WorkspaceOpenProvider } from "@/components/chat/workspace-open-context";
import {
  artifactPayloadSupportsWorkspace,
  artifactWorkspaceTarget,
  isSandboxPath,
  Markdown,
} from "./markdown";
import { mermaidThemeName } from "./mermaid-diagram";

describe("Markdown links", () => {
  test("renders downloadable artifacts as compact typed chips", () => {
    const html = renderToStaticMarkup(
      <Markdown>{"[Download report](/api/artifacts/report/content)"}</Markdown>,
    );

    expect(html).toContain('href="/api/artifacts/report/content"');
    expect(html).toContain("Download report");
    expect(html).toContain(">D<"); // round badge shows the label initial
    expect(html).toContain("rounded-full");
  });

  test("keeps web, protocol-relative, route and anchor links as links", () => {
    for (const href of ["//example.com/report.pdf", "/api/reports/report.pdf", "#report.pdf"]) {
      const html = renderToStaticMarkup(<Markdown>{`[Report](${href})`}</Markdown>);
      expect(html).toContain(`href="${href}"`);
    }
    expect(isSandboxPath("file:///root/work/a.pdf")).toBe(true);
    expect(isSandboxPath("/home/user/work/a.pdf")).toBe(true);
    expect(isSandboxPath("output/report.pdf")).toBe(true);
    expect(isSandboxPath("https://x.test/a.pdf")).toBe(false);
    expect(isSandboxPath("/api/artifacts/a.pdf")).toBe(false);
  });

  test("renders unpublished local files as honest inert chips", () => {
    for (const href of [
      "/home/user/work/report.pdf",
      "output/report.pdf",
      "file:///Users/me/report.pdf",
      "sandbox:/root/work/report.pdf",
      "C:/Users/me/report.pdf",
      "/root/work/notes.md",
      "/home/user/work/page.html",
      "/etc/agent/config.toml",
      "/usr/local/share/report.md",
      "out/chart.svg",
    ]) {
      const html = renderToStaticMarkup(
        <WorkspaceOpenProvider value={() => {}}>
          <Markdown>{`[Report](${href})`}</Markdown>
        </WorkspaceOpenProvider>,
      );
      expect(html).toContain("Report");
      expect(html).toContain('title="Local file path - not published"');
      expect(html).not.toContain("href=");
      expect(html).not.toContain("Published under Session files");
    }
  });

  test("reads a typed chip label from a formatted link text", () => {
    const bold = renderToStaticMarkup(
      <Markdown>{"[**Quarterly** report](https://example.com/report.pdf)"}</Markdown>,
    );
    expect(bold).toContain('data-chip="true"');
    expect(bold).toContain('<span class="max-w-56 truncate">Quarterly report</span>');
    expect(bold).toContain(">Q<"); // round badge shows the label initial
    expect(bold).not.toContain("[object Object]");
    expect(bold).not.toContain(">Open<");

    const code = renderToStaticMarkup(
      <Markdown>{"[`data.csv`](https://example.com/data.csv)"}</Markdown>,
    );
    expect(code).toContain('data-chip="true"');
    expect(code).toContain('<span class="max-w-56 truncate">data.csv</span>');
    expect(code).toContain(">D<");
    expect(code).not.toContain(">Open<");

    const mixed = renderToStaticMarkup(
      <Markdown>{"[**Quarterly** `data.csv` report](https://example.com/data.csv)"}</Markdown>,
    );
    expect(mixed).toContain("Quarterly data.csv report");
    expect(mixed).toContain(">Q<");
  });

  test("keeps a link label when it is an image or spans lines", () => {
    const image = renderToStaticMarkup(
      <Markdown>
        {"[![Chart legend](https://cdn.example.com/a.png)](https://example.com/a.pdf)"}
      </Markdown>,
    );
    expect(image).toContain("Chart legend");

    const broken = renderToStaticMarkup(
      <Markdown>{"[Quarterly\nreport](https://example.com/report.pdf)"}</Markdown>,
    );
    expect(broken).toContain("Quarterly");
    expect(broken).not.toContain("[object Object]");
  });

  test("falls back to Open when a link carries no readable text", () => {
    const html = renderToStaticMarkup(<Markdown>{"[](https://example.com/report.pdf)"}</Markdown>);
    expect(html).toContain('<span class="max-w-56 truncate">Open</span>');
  });

  test("preserves formatted labels on inert local links", () => {
    const html = renderToStaticMarkup(
      <WorkspaceOpenProvider value={() => {}}>
        <Markdown>{"[**Quarterly** report](output/report.pdf)"}</Markdown>
      </WorkspaceOpenProvider>,
    );
    expect(html).toContain("<strong>Quarterly</strong> report");
    expect(html).not.toContain("[object Object]");
    expect(html).not.toContain("href=");
  });

  test("renders local images as inert alt text without an image request", () => {
    for (const src of [
      "/Users/me/secret.png",
      "output/secret.png",
      "file:///Users/me/secret.png",
      "sandbox:/root/work/secret.png",
      "C:/Users/me/secret.png",
      "/etc/agent/secret.png",
      "/usr/local/share/secret.png",
    ]) {
      const html = renderToStaticMarkup(
        <WorkspaceOpenProvider value={() => {}}>
          <Markdown>{`![Secret diagram](${src})`}</Markdown>
        </WorkspaceOpenProvider>,
      );
      expect(html).toContain("Secret diagram");
      expect(html).not.toContain("<img");
      expect(html).not.toContain('rel="preload"');
      expect(html).not.toContain(src);
    }
  });

  test("loads the files this app stores at once", () => {
    for (const src of [
      "/api/artifacts/0b6f6f2e-6c64-4f1e-9d3c-1d2f3a4b5c6d/content",
      "/api/uploads/7c1e2d3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f/content",
    ]) {
      const html = renderToStaticMarkup(<Markdown>{`![Chart](${src})`}</Markdown>);
      expect(html).toContain(`<img src="${src}"`);
      expect(html).toContain('alt="Chart"');
    }
  });

  test("waits for the reader on any other path of this app, such as a sandbox preview that can redirect anywhere", () => {
    for (const src of [
      "/api/port-proxy/thread-1/3000/chart.png",
      "/api/desktop-proxy/thread-1/view/cap/x.png",
      "/api/port%2Dproxy/thread-1/3000/chart.png",
      "/api/./port-proxy/thread-1/3000/chart.png",
      "../api/port-proxy/thread-1/3000/chart.png",
      "/api/artifacts/../port-proxy/thread-1/3000/chart.png",
      "/api/artifacts/0b6f6f2e-6c64-4f1e-9d3c-1d2f3a4b5c6d/content/../../x",
      "/_next/image?url=%2Fapi%2Fport-proxy%2Fx&w=64&q=75",
      "docs/diagram.svg",
    ]) {
      const html = renderToStaticMarkup(<Markdown>{`![Chart](${src})`}</Markdown>);
      expect([src, html.includes("<img"), html.includes("Show image from this site")]).toEqual([src, false, true]);
    }
  });

  test("fetches nothing from another host until the reader asks", () => {
    for (const [src, host] of [
      ["https://cdn.example.com/chart.png?q=the+secret", "cdn.example.com"],
      ["//cdn.example.com/chart.png", "cdn.example.com"],
      ["http://leak.example.net:8080/x.png", "leak.example.net:8080"],
    ] as const) {
      const html = renderToStaticMarkup(<Markdown>{`![Chart](${src})`}</Markdown>);
      expect(html).not.toContain("<img");
      expect(html).not.toContain('rel="preload"');
      expect(html).not.toContain(src);
      expect(html).toContain(`Show image from ${host}`);
      expect(html).toContain(`aria-label="Show image &quot;Chart&quot; from ${host}"`);
    }
  });

  test("keeps relative wiki links outside a session; their images wait for the reader", () => {
    const html = renderToStaticMarkup(
      <Markdown>{"[README](README.md)\n\n![Diagram](docs/diagram.svg)"}</Markdown>,
    );
    expect(html).toContain('href="README.md"');
    expect(html).not.toContain("<img");
    expect(html).toContain("Show image from this site");
  });

  test("blocks explicit filesystem links and images outside a session", () => {
    const links = [
      "file:///Users/me/secret.txt",
      "/root/api/artifacts/secret.pdf",
      "/home/u/agent/artifacts/file.zip",
      "/etc/agent/secret.txt",
      "/usr/local/share/secret.txt",
    ];
    for (const href of links) {
      const html = renderToStaticMarkup(<Markdown>{`[Secret](${href})`}</Markdown>);
      expect(html).toContain("Secret");
      expect(html).not.toContain("href=");
    }
    const image = renderToStaticMarkup(
      <Markdown>{"![Secret](sandbox:/root/work/secret.png)"}</Markdown>,
    );
    expect(image).toContain("Secret");
    expect(image).not.toContain("<img");
    expect(image).not.toContain('rel="preload"');
  });

  test("keeps only canonical artifact routes on the artifact link path", () => {
    for (const href of [
      "/api/artifacts/artifact-1/content?download=1",
      "/agent/artifacts/artifact-1",
      "https://app.useagent.org/api/artifacts/artifact-1/content",
      "https://app.useagent.org/api/artifacts/artifact-1/content?download=1",
    ]) {
      const html = renderToStaticMarkup(<Markdown>{`[Artifact](${href})`}</Markdown>);
      expect(html).toContain(`href="${href.replace("&", "&amp;")}"`);
      expect(html).toContain("rounded-full");
    }
  });

  test("keeps sanitizer-rejected schemes as inert text", () => {
    for (const href of ["javascript:alert('nope')", "data:text/html,nope"]) {
      const html = renderToStaticMarkup(<Markdown>{`[Open report](${href})`}</Markdown>);
      expect(html).toContain("Open report");
      expect(html).not.toContain("<a");
      expect(html).not.toContain(href);
    }
  });

  test("links without fetching a favicon from the linked host", () => {
    for (const md of ["[Docs](https://the-secret.example.com/docs/)", "[Router](http://192.168.1.1/)"]) {
      const html = renderToStaticMarkup(<Markdown>{md}</Markdown>);
      expect(html).toMatch(/<a href="https?:\/\/(the-secret\.example\.com\/docs\/|192\.168\.1\.1\/)"/);
      expect(html).not.toContain("<img");
      expect(html).not.toContain("favicon.ico");
    }
  });

  test("keeps ordinary links on the plain markdown link path", () => {
    const html = renderToStaticMarkup(
      <Markdown>{"[Documentation](https://useagent.org/docs/)"}</Markdown>,
    );

    expect(html).toContain('href="https://useagent.org/docs/"');
    expect(html).not.toContain("rounded-full");
  });

  test("recognizes old and current workpiece preview URLs", () => {
    expect(
      artifactWorkspaceTarget(
        "/api/artifacts/deck%201/content",
        "Preview the Quarterly deck",
        "https://app.useagent.org",
      ),
    ).toEqual({ id: "deck 1", name: "Quarterly deck" });
    expect(
      artifactWorkspaceTarget(
        "https://app.useagent.org/agent/artifacts/sheet-1",
        "Preview Budget.xlsx",
        "https://app.useagent.org",
      ),
    ).toEqual({ id: "sheet-1", name: "Budget.xlsx" });
    expect(
      artifactWorkspaceTarget(
        "https://app.useagent.org/agent/artifacts/deck-1",
        "Open presentation preview",
        "https://app.useagent.org",
      ),
    ).toEqual({ id: "deck-1", name: "presentation" });
    expect(
      artifactWorkspaceTarget(
        "/api/artifacts/deck-1/content?download=1",
        "Preview deck",
        "https://app.useagent.org",
      ),
    ).toBeNull();
    expect(
      artifactWorkspaceTarget(
        "https://evil.example/api/artifacts/deck-1/content",
        "Preview deck",
        "https://app.useagent.org",
      ),
    ).toBeNull();
  });

  test("does not speculate about workspace support before metadata resolves", () => {
    const html = renderToStaticMarkup(
      <WorkspaceOpenProvider value={() => {}}>
        <Markdown>{"[Preview the deck](/api/artifacts/deck-1/content)"}</Markdown>
      </WorkspaceOpenProvider>,
    );

    expect(html).toContain('href="/api/artifacts/deck-1/content"');
    expect(html).toContain('target="_blank"');
  });

  test("uses authoritative artifact metadata for workspace eligibility", () => {
    expect(
      artifactPayloadSupportsWorkspace({ artifact: { workpiece: { kind: "presentation" } } }),
    ).toBe(true);
    expect(
      artifactPayloadSupportsWorkspace({
        artifact: { workpiece: null, preview_pdf_url: "/preview" },
      }),
    ).toBe(true);
    expect(
      artifactPayloadSupportsWorkspace({
        artifact: { content_type: "video/mp4", workpiece: null, preview_pdf_url: null },
      }),
    ).toBe(false);
  });

  test("keeps artifact Download chips as download links inside a session", () => {
    const html = renderToStaticMarkup(
      <WorkspaceOpenProvider value={() => {}}>
        <Markdown>{"[Download the deck](/api/artifacts/deck-1/content?download=1)"}</Markdown>
      </WorkspaceOpenProvider>,
    );

    expect(html).toContain('href="/api/artifacts/deck-1/content?download=1"');
    expect(html).toContain('target="_blank"');
  });
});

describe("Markdown long words", () => {
  test("wraps unbroken words in the column while tables keep natural widths", () => {
    const html = renderToStaticMarkup(
      <Markdown>{`https://example.com/${"a".repeat(200)}`}</Markdown>,
    );

    expect(html).toContain("[overflow-wrap:anywhere]");
    expect(html).toContain("[&amp;_table]:[overflow-wrap:normal]");
  });
});

describe("Markdown mermaid blocks", () => {
  const diagram = "```mermaid\ngraph TD\n  A[Start] --> B[End]\n```";

  test("falls back to the plain code block, source and copy button intact", () => {
    // Server render (and any client state before the lazily loaded library
    // arrives, or after a parse failure) is the fallback: the source in a
    // code block card, never an error or a blank.
    const html = renderToStaticMarkup(<Markdown>{diagram}</Markdown>);

    expect(html).toContain("graph TD");
    expect(html).toContain("Start");
    expect(html).toContain(">Mermaid<"); // header label on the fallback card
    expect(html).toContain("Copy"); // the copy button still copies the source
    expect(html).not.toContain("mermaid-diagram-");
  });

  test("a broken mermaid block shows its source the same way", () => {
    const broken = "```mermaid\ngraph TD\n  A -->>>\n```";
    const html = renderToStaticMarkup(<Markdown>{broken}</Markdown>);

    expect(html).toContain("graph TD");
    expect(html).toContain(">Mermaid<");
    expect(html).toContain("Copy");
  });

  test("a diagram renders only when the reader asks, whatever its source names", () => {
    for (const code of ['graph TD\n  A@{ img: "/api/port-proxy/t/3000/x.png" }', "graph TD\n  A --> B"]) {
      const html = renderToStaticMarkup(<Markdown>{`\`\`\`mermaid\n${code}\n\`\`\``}</Markdown>);
      expect(html).toContain("Show diagram");
      expect(html).toContain("graph TD");
      expect(html).not.toContain("mermaid-diagram-");
    }
  });

  test("picks the mermaid palette that follows the app theme", () => {
    expect(mermaidThemeName(true)).toBe("dark");
    expect(mermaidThemeName(false)).toBe("default");
  });

  test("other fenced blocks keep the code block path", () => {
    const html = renderToStaticMarkup(
      <Markdown>{"```ts\nconst answer = 42;\n```"}</Markdown>,
    );

    expect(html).toContain("const answer = 42;");
    expect(html).toContain(">TypeScript<");
  });

  test("keeps the full language name when it has symbols", () => {
    const cases: [string, string][] = [
      ["c++", "C++"],
      ["c#", "C#"],
      ["objective-c", "Objective-C"],
      ["f#", "F#"],
    ];
    for (const [fence, label] of cases) {
      const html = renderToStaticMarkup(<Markdown>{`\`\`\`${fence}\nint x = 1;\n\`\`\``}</Markdown>);
      expect(html).toContain(`>${label}<`);
    }
  });
});
