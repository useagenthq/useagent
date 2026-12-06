import { describe, expect, test } from "bun:test";
import {
  DEFAULT_USEAGENT_ORIGIN,
  USE_BADGE_IMAGE_URL,
  generateUseInUseAgentBadge,
} from "./use-in-useagent-badge";

describe("generateUseInUseAgentBadge", () => {
  test("canonicalizes owner and name shorthand", () => {
    expect(generateUseInUseAgentBadge("owner/repo", DEFAULT_USEAGENT_ORIGIN)).toEqual({
      ok: true,
      skillUrl: "https://github.com/owner/repo",
      link: "https://app.useagent.org/use?skill=https%3A%2F%2Fgithub.com%2Fowner%2Frepo",
      markdown:
        "[![Use in UseAgent](https://raw.githubusercontent.com/useagenthq/useagent/main/docs-site/public/badges/use-in-useagent.svg)](https://app.useagent.org/use?skill=https%3A%2F%2Fgithub.com%2Fowner%2Frepo)",
      html: '<a href="https://app.useagent.org/use?skill=https%3A%2F%2Fgithub.com%2Fowner%2Frepo"><img src="https://raw.githubusercontent.com/useagenthq/useagent/main/docs-site/public/badges/use-in-useagent.svg" alt="Use in UseAgent"></a>',
    });
  });

  test("drops dot git and a trailing slash from a repository URL", () => {
    const result = generateUseInUseAgentBadge(
      "https://github.com/owner/repo.git/",
      DEFAULT_USEAGENT_ORIGIN,
    );
    expect(result.ok && result.skillUrl).toBe("https://github.com/owner/repo");
  });

  test("canonicalizes www.github.com", () => {
    const result = generateUseInUseAgentBadge(
      "https://www.github.com/owner/repo",
      DEFAULT_USEAGENT_ORIGIN,
    );
    expect(result.ok && result.skillUrl).toBe("https://github.com/owner/repo");
  });

  test("keeps a nested tree folder path", () => {
    const result = generateUseInUseAgentBadge(
      "https://github.com/owner/repo/tree/main/skills/review",
      DEFAULT_USEAGENT_ORIGIN,
    );
    expect(result.ok && result.skillUrl).toBe(
      "https://github.com/owner/repo/tree/main/skills/review",
    );
  });

  test("turns a blob SKILL.md link into its tree folder", () => {
    const result = generateUseInUseAgentBadge(
      "https://github.com/owner/repo/blob/main/skills/review/SKILL.md",
      DEFAULT_USEAGENT_ORIGIN,
    );
    expect(result.ok && result.skillUrl).toBe(
      "https://github.com/owner/repo/tree/main/skills/review",
    );
  });

  test("rejects a blob link that names no file", () => {
    expect(
      generateUseInUseAgentBadge("https://github.com/owner/repo/blob/main", DEFAULT_USEAGENT_ORIGIN),
    ).toEqual({
      ok: false,
      field: "skill",
      message: "Enter a GitHub repository or folder link, like https://github.com/owner/repo.",
    });
  });

  test("keeps a tree link to the top of a ref", () => {
    const result = generateUseInUseAgentBadge("https://github.com/owner/repo/tree/dev", DEFAULT_USEAGENT_ORIGIN);
    expect(result.ok && result.skillUrl).toBe("https://github.com/owner/repo/tree/dev");
  });

  test("turns a top-level SKILL.md blob link into the tree link of its ref", () => {
    const result = generateUseInUseAgentBadge(
      "https://github.com/owner/repo/blob/dev/SKILL.md",
      DEFAULT_USEAGENT_ORIGIN,
    );
    expect(result.ok && result.skillUrl).toBe("https://github.com/owner/repo/tree/dev");
  });

  test("canonicalizes a repository URL with an empty path segment", () => {
    const result = generateUseInUseAgentBadge(
      "https://github.com/owner//repo/tree/main/x",
      DEFAULT_USEAGENT_ORIGIN,
    );
    expect(result.ok && result.skillUrl).toBe(
      "https://github.com/owner/repo/tree/main/x",
    );
  });

  test("drops a query, hash, and trailing slash", () => {
    const result = generateUseInUseAgentBadge(
      "https://github.com/owner/repo/tree/main/skills/review/?tab=readme#usage",
      DEFAULT_USEAGENT_ORIGIN,
    );
    expect(result.ok && result.skillUrl).toBe(
      "https://github.com/owner/repo/tree/main/skills/review",
    );
  });

  test("encodes percent escapes, spaces, and ampersands in the use link", () => {
    const result = generateUseInUseAgentBadge(
      "https://github.com/owner/repo/tree/main/a%20b&c",
      DEFAULT_USEAGENT_ORIGIN,
    );
    expect(result).toEqual({
      ok: true,
      skillUrl: "https://github.com/owner/repo/tree/main/a%20b%26c",
      link: "https://app.useagent.org/use?skill=https%3A%2F%2Fgithub.com%2Fowner%2Frepo%2Ftree%2Fmain%2Fa%2520b%2526c",
      markdown:
        "[![Use in UseAgent](https://raw.githubusercontent.com/useagenthq/useagent/main/docs-site/public/badges/use-in-useagent.svg)](https://app.useagent.org/use?skill=https%3A%2F%2Fgithub.com%2Fowner%2Frepo%2Ftree%2Fmain%2Fa%2520b%2526c)",
      html: '<a href="https://app.useagent.org/use?skill=https%3A%2F%2Fgithub.com%2Fowner%2Frepo%2Ftree%2Fmain%2Fa%2520b%2526c"><img src="https://raw.githubusercontent.com/useagenthq/useagent/main/docs-site/public/badges/use-in-useagent.svg" alt="Use in UseAgent"></a>',
    });
  });

  test("escapes Markdown link punctuation in the skill value", () => {
    const result = generateUseInUseAgentBadge(
      "https://github.com/owner/repo/tree/main/a)b(c",
      DEFAULT_USEAGENT_ORIGIN,
    );
    expect(result.ok && result.link).toBe(
      "https://app.useagent.org/use?skill=https%3A%2F%2Fgithub.com%2Fowner%2Frepo%2Ftree%2Fmain%2Fa%29b%28c",
    );
  });

  for (const skill of ["github.com/myorg", "www.github.com/owner"]) {
    test(`rejects ambiguous shorthand ${skill}`, () => {
      expect(generateUseInUseAgentBadge(skill, "")).toEqual({
        ok: false,
        field: "skill",
        message:
          "Enter a GitHub repository or folder link, like https://github.com/owner/repo.",
      });
    });
  }

  test("rejects a non-GitHub host", () => {
    expect(generateUseInUseAgentBadge("https://example.com/owner/repo", "")).toEqual({
      ok: false,
      field: "skill",
      message:
        "Enter a GitHub repository or folder link, like https://github.com/owner/repo.",
    });
  });

  test("rejects an empty skill", () => {
    expect(generateUseInUseAgentBadge("", "")).toEqual({
      ok: false,
      field: "skill",
      message:
        "Enter a GitHub repository or folder link, like https://github.com/owner/repo.",
    });
  });

  test("uses the default for a blank origin", () => {
    const result = generateUseInUseAgentBadge("owner/repo", "   ");
    expect(result.ok && result.link).toBe(
      "https://app.useagent.org/use?skill=https%3A%2F%2Fgithub.com%2Fowner%2Frepo",
    );
  });

  test("normalizes a self-hosted origin without a trailing slash", () => {
    const result = generateUseInUseAgentBadge("owner/repo", "https://agents.example.com/");
    expect(result.ok && result.link).toBe(
      "https://agents.example.com/use?skill=https%3A%2F%2Fgithub.com%2Fowner%2Frepo",
    );
  });

  test("keeps a port and a punycode host", () => {
    const result = generateUseInUseAgentBadge("owner/repo", "https://xn--bcher-kva.example:8443");
    expect(result.ok && result.link).toBe(
      "https://xn--bcher-kva.example:8443/use?skill=https%3A%2F%2Fgithub.com%2Fowner%2Frepo",
    );
  });

  test("normalizes the origin host and accepts http", () => {
    const result = generateUseInUseAgentBadge("owner/repo", "http://Agents.Example.COM/");
    expect(result.ok && result.link).toBe(
      "http://agents.example.com/use?skill=https%3A%2F%2Fgithub.com%2Fowner%2Frepo",
    );
  });

  for (const origin of [
    "https://agents.example.com/app",
    "https://user:pass@agents.example.com/",
    "https://agents.example.com/?mode=badge",
    "https://agents.example.com/#badge",
    "ftp://agents.example.com/",
    "not a URL",
    'https://x"onclick="alert(1)"',
    "https://app.useagent.org)",
    "https://agents_example.com/",
    "http://[::1]:3000/",
  ]) {
    test(`rejects invalid origin ${origin}`, () => {
      expect(generateUseInUseAgentBadge("owner/repo", origin)).toEqual({
        ok: false,
        field: "origin",
        message: "Enter the address of your UseAgent app, like https://app.useagent.org.",
      });
    });
  }

  test("keeps ampersands out of the HTML href attribute", () => {
    const result = generateUseInUseAgentBadge(
      "https://github.com/owner/repo/tree/main/a&b",
      DEFAULT_USEAGENT_ORIGIN,
    );
    expect(result.ok && result.html).toBe(
      '<a href="https://app.useagent.org/use?skill=https%3A%2F%2Fgithub.com%2Fowner%2Frepo%2Ftree%2Fmain%2Fa%2526b"><img src="https://raw.githubusercontent.com/useagenthq/useagent/main/docs-site/public/badges/use-in-useagent.svg" alt="Use in UseAgent"></a>',
    );
    expect(USE_BADGE_IMAGE_URL).toBe(
      "https://raw.githubusercontent.com/useagenthq/useagent/main/docs-site/public/badges/use-in-useagent.svg",
    );
  });
});
