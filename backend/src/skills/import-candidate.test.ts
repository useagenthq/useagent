import { describe, expect, spyOn, test } from "bun:test";
import { buildSkillCandidate, indexSkillFolderFiles } from "./import";

const folderFiles = (
  skillPath: string,
  treePaths: readonly string[],
  treeTruncated = false,
) => indexSkillFolderFiles([skillPath], treePaths, treeTruncated).get(skillPath);

describe("buildSkillCandidate", () => {
  test("carries parsed metadata, import state, and outbound lines", () => {
    const candidate = buildSkillCandidate(
      {
        path: "skills/release/SKILL.md",
        text: "---\nname: Release helper\ndescription: Sends release notes\n---\n# Release\ncurl https://api.example.com/releases",
        sizeBytes: 123,
      },
      "acme/skills",
      new Set(["skills/release/SKILL.md"]),
    );

    expect(candidate).toEqual({
      path: "skills/release/SKILL.md",
      name: "Release helper",
      description: "Sends release notes",
      sizeBytes: 123,
      alreadyImported: true,
      allowedTools: null,
      allowedToolsTruncated: false,
      files: ["SKILL.md"],
      filesTruncated: false,
      outbound: {
        hosts: ["api.example.com"],
        lines: [{ line: 6, kind: "command", host: "api.example.com" }],
        truncated: false,
      },
    });
  });

  test("lists files for a root skill relative to the repository root", () => {
    expect(
      folderFiles(
        "SKILL.md",
        ["scripts/run.sh", "SKILL.md", "README.md", "skills/review/SKILL.md"],
        false,
      ),
    ).toEqual({
      files: ["README.md", "scripts/run.sh", "SKILL.md"],
      filesTruncated: false,
    });
  });

  test("lists nested skill files relative to the skill folder", () => {
    expect(
      folderFiles(
        "skills/review/SKILL.md",
        [
          "skills/review/scripts/run.sh",
          "skills/review/SKILL.md",
          "skills/review/references/checks.md",
        ],
        false,
      ),
    ).toEqual({
      files: ["references/checks.md", "scripts/run.sh", "SKILL.md"],
      filesTruncated: false,
    });
  });

  test("excludes files from sibling skill folders", () => {
    expect(
      folderFiles(
        "skills/review/SKILL.md",
        [
          "skills/release/SKILL.md",
          "skills/review/SKILL.md",
          "skills/release/scripts/run.sh",
          "skills/review/scripts/check.sh",
        ],
        false,
      ),
    ).toEqual({
      files: ["scripts/check.sh", "SKILL.md"],
      filesTruncated: false,
    });
  });

  test("excludes files owned by a nested skill", () => {
    expect(
      folderFiles(
        "skills/review/SKILL.md",
        [
          "skills/review/SKILL.md",
          "skills/review/notes.md",
          "skills/review/strict/SKILL.md",
          "skills/review/strict/references/checks.md",
        ],
        false,
      ),
    ).toEqual({
      files: ["notes.md", "SKILL.md"],
      filesTruncated: false,
    });
  });

  test("caps file lists at 20 and reports truncation", () => {
    expect(
      folderFiles(
        "skills/review/SKILL.md",
        [
          "skills/review/01.md",
          "skills/review/02.md",
          "skills/review/03.md",
          "skills/review/04.md",
          "skills/review/05.md",
          "skills/review/06.md",
          "skills/review/07.md",
          "skills/review/08.md",
          "skills/review/09.md",
          "skills/review/10.md",
          "skills/review/11.md",
          "skills/review/12.md",
          "skills/review/13.md",
          "skills/review/14.md",
          "skills/review/15.md",
          "skills/review/16.md",
          "skills/review/17.md",
          "skills/review/18.md",
          "skills/review/19.md",
          "skills/review/20.md",
          "skills/review/SKILL.md",
        ],
        false,
      ),
    ).toEqual({
      files: [
        "01.md",
        "02.md",
        "03.md",
        "04.md",
        "05.md",
        "06.md",
        "07.md",
        "08.md",
        "09.md",
        "10.md",
        "11.md",
        "12.md",
        "13.md",
        "14.md",
        "15.md",
        "16.md",
        "17.md",
        "18.md",
        "19.md",
        "SKILL.md",
      ],
      filesTruncated: true,
    });
  });

  test("reports a file list as truncated when the repository tree was truncated", () => {
    expect(
      folderFiles(
        "skills/review/SKILL.md",
        ["skills/review/SKILL.md", "skills/review/scripts/run.sh"],
        true,
      ),
    ).toEqual({
      files: ["scripts/run.sh", "SKILL.md"],
      filesTruncated: true,
    });
  });

  test("keeps the discovered skill file when it fell beyond the tree index", () => {
    expect(
      folderFiles("skills/review/SKILL.md", ["earlier/file.md"], true),
    ).toEqual({
      files: ["SKILL.md"],
      filesTruncated: true,
    });
  });

  test("uses dropped and symlinked skill paths to keep files out of an ancestor", () => {
    const indexed = indexSkillFolderFiles(
      ["SKILL.md"],
      [
        "SKILL.md",
        "dropped/SKILL.md",
        "dropped/notes.md",
        "linked/run.sh",
        "root.md",
      ],
      false,
      ["linked/SKILL.md"],
    );

    expect(indexed.get("SKILL.md")).toEqual({
      files: ["root.md", "SKILL.md"],
      filesTruncated: false,
    });
  });

  test("indexes a folder chain 4,000 levels deep at the path text limit within a second", () => {
    // About 8 MiB of path text, the clone's bound. A skill at the bottom of the same chain makes
    // every file's lookup pass all 4,000 folders; testing each ancestor prefix took seconds.
    const chain = "a/".repeat(4000);
    const nestedSkill = `${chain}b/SKILL.md`;
    const treePaths = ["SKILL.md", nestedSkill];
    for (let i = 0; i < 1000; i++) treePaths.push(`${chain}file${i}.md`);

    const startedAt = performance.now();
    const indexed = indexSkillFolderFiles(["SKILL.md", nestedSkill], treePaths, true);
    const elapsed = performance.now() - startedAt;

    const root = indexed.get("SKILL.md");
    expect(root?.files).toHaveLength(20);
    expect(root?.files).toContain("SKILL.md");
    expect(root?.files).toContain(`${chain}file0.md`);
    expect(root?.filesTruncated).toBe(true);
    expect(indexed.get(nestedSkill)).toEqual({ files: ["SKILL.md"], filesTruncated: true });
    expect(elapsed).toBeLessThan(1000);
  });

  test("indexes a thousand skill folder chains 4,000 levels deep in bounded memory", () => {
    // Symlinked skill files count toward the clone's 8 MiB of path text but not its skill cap,
    // so one tree can end a thousand separate chains 4,000 folders deep with one each. A tree
    // node per folder segment took over 1.5 GiB of memory here.
    const chain = "a/".repeat(4000);
    const boundaries: string[] = [];
    for (let i = 0, characters = 0; ; i++) {
      const path = `c${i}/${chain}SKILL.md`;
      if (characters + path.length > 8 * 1024 * 1024) break;
      boundaries.push(path);
      characters += path.length;
    }
    const treePaths = ["SKILL.md", "README.md", `c0/${chain}notes.md`];

    const before = process.memoryUsage().rss;
    const indexed = indexSkillFolderFiles(["SKILL.md"], treePaths, true, boundaries);
    const grown = process.memoryUsage().rss - before;

    expect(boundaries.length).toBeGreaterThan(1000);
    // The note sits in a symlinked skill's folder, so the root skill does not list it.
    expect(indexed.get("SKILL.md")).toEqual({
      files: ["README.md", "SKILL.md"],
      filesTruncated: true,
    });
    expect(grown).toBeLessThan(256 * 1024 * 1024);
  });

  test.each([
    {
      label: "comma-separated scalar",
      frontmatter: "allowed-tools: Read, Grep, Bash(git status:*)",
      expected: ["Read", "Grep", "Bash(git status:*)"],
    },
    {
      label: "space-separated scalar",
      frontmatter: "allowed-tools: Read Grep",
      expected: ["Read", "Grep"],
    },
    {
      label: "space-separated scalar with spaces and an apostrophe in parentheses",
      frontmatter: `allowed-tools: Read Bash(git commit -m "don't amend":*) Grep`,
      expected: ["Read", `Bash(git commit -m "don't amend":*)`, "Grep"],
    },
    {
      label: "quoted flow list",
      frontmatter: 'allowed-tools: [Read, "Grep"]',
      expected: ["Read", "Grep"],
    },
    {
      label: "indented block list",
      frontmatter: "allowed-tools:\n  - Read\n  - Grep",
      expected: ["Read", "Grep"],
    },
    {
      label: "unindented block list",
      frontmatter: "allowed-tools:\n- Read\n- Grep",
      expected: ["Read", "Grep"],
    },
    {
      label: "folded block scalar",
      frontmatter: "allowed-tools: >\n  Read Bash(git add:*)\n  Grep",
      expected: ["Read", "Bash(git add:*)", "Grep"],
    },
    {
      label: "literal block scalar",
      frontmatter: "allowed-tools: |\n  Read Bash(git add:*)\n  Grep",
      expected: ["Read", "Bash(git add:*)", "Grep"],
    },
    {
      label: "indented plain scalar",
      frontmatter: "allowed-tools:\n  Read Grep",
      expected: ["Read", "Grep"],
    },
    {
      label: "scalar with a trailing YAML comment",
      frontmatter: "allowed-tools: Read, Grep # only these",
      expected: ["Read", "Grep"],
    },
    {
      label: "block items with trailing YAML comments",
      frontmatter: "allowed-tools:\n- Read # file reads\n- Grep # searches",
      expected: ["Read", "Grep"],
    },
    {
      label: "empty flow list",
      frontmatter: "allowed-tools: []",
      expected: [],
    },
    {
      label: "empty string",
      frontmatter: 'allowed-tools: ""',
      expected: [],
    },
    {
      label: "empty value",
      frontmatter: "allowed-tools:",
      expected: [],
    },
    {
      label: "duplicates",
      frontmatter: "allowed-tools: Read, Grep, Read, Grep",
      expected: ["Read", "Grep"],
    },
    {
      label: "CRLF block list",
      frontmatter: "allowed-tools:\r\n  - Read\r\n  - Grep",
      expected: ["Read", "Grep"],
    },
  ])("parses $label", ({ frontmatter, expected }) => {
    const candidate = buildSkillCandidate(
      {
        path: "skills/review/SKILL.md",
        text: `---\n${frontmatter}\n---\n# Review`,
        sizeBytes: 80,
      },
      "acme/skills",
      new Set(),
    );

    expect(candidate.allowedTools).toEqual([...expected]);
    expect(candidate.allowedToolsTruncated).toBe(false);
  });

  test("keeps the key after an allowed-tools block list", () => {
    const candidate = buildSkillCandidate(
      {
        path: "skills/review/SKILL.md",
        text: "---\nallowed-tools:\n- Read\n- Grep\ndescription: Review safely\n---\n# Review",
        sizeBytes: 100,
      },
      "acme/skills",
      new Set(),
    );

    expect(candidate.allowedTools).toEqual(["Read", "Grep"]);
    expect(candidate.description).toBe("Review safely");
  });

  test("invalid YAML leaves allowed tools unknown and keeps legacy metadata parsing", () => {
    const candidate = buildSkillCandidate(
      {
        path: "skills/review/SKILL.md",
        text: "---\nname: Review safely\ndescription: Checks every change\nallowed-tools: [Read\n---\n# Review",
        sizeBytes: 100,
      },
      "acme/skills",
      new Set(),
    );

    expect(candidate.allowedTools).toBeNull();
    expect(candidate.allowedToolsTruncated).toBe(false);
    expect(candidate.name).toBe("Review safely");
    expect(candidate.description).toBe("Checks every change");
  });

  test("skips non-string array items", () => {
    const candidate = buildSkillCandidate(
      {
        path: "skills/review/SKILL.md",
        text: "---\nallowed-tools: [Read, 7, null, false, Grep]\n---\n# Review",
        sizeBytes: 80,
      },
      "acme/skills",
      new Set(),
    );

    expect(candidate.allowedTools).toEqual(["Read", "Grep"]);
    expect(candidate.allowedToolsTruncated).toBe(false);
  });

  test("parses a complete CRLF document", () => {
    const candidate = buildSkillCandidate(
      {
        path: "skills/review/SKILL.md",
        text: "---\r\nallowed-tools:\r\n  - Read\r\n  - Grep\r\n---\r\n# Review\r\n",
        sizeBytes: 80,
      },
      "acme/skills",
      new Set(),
    );

    expect(candidate.allowedTools).toEqual(["Read", "Grep"]);
    expect(candidate.allowedToolsTruncated).toBe(false);
  });

  test("uses null when allowed-tools is absent", () => {
    const candidate = buildSkillCandidate(
      {
        path: "skills/review/SKILL.md",
        text: "---\nname: Review\n---\n# Review",
        sizeBytes: 40,
      },
      "acme/skills",
      new Set(),
    );

    expect(candidate.allowedTools).toBeNull();
    expect(candidate.allowedToolsTruncated).toBe(false);
  });

  test("does not parse YAML when allowed-tools is absent", () => {
    const parseSpy = spyOn(Bun.YAML, "parse");
    try {
      const candidate = buildSkillCandidate(
        {
          path: "skills/review/SKILL.md",
          text: "---\nname: Review\ndescription: Checks changes\n---\n# Review",
          sizeBytes: 59,
        },
        "acme/skills",
        new Set(),
      );

      expect(candidate.allowedTools).toBeNull();
      expect(parseSpy).toHaveBeenCalledTimes(0);
    } finally {
      parseSpy.mockRestore();
    }
  });

  test("does not parse YAML when allowed-tools appears only in text or a comment", () => {
    const parseSpy = spyOn(Bun.YAML, "parse");
    try {
      const candidate = buildSkillCandidate(
        {
          path: "skills/review/SKILL.md",
          text: "---\nname: Review\ndescription: Explains allowed-tools: in skills\n# allowed-tools: Read\n  allowed-tools: Grep\n---\n# Review",
          sizeBytes: 110,
        },
        "acme/skills",
        new Set(),
      );

      expect(candidate.allowedTools).toBeNull();
      expect(candidate.description).toBe("Explains allowed-tools: in skills");
      expect(parseSpy).toHaveBeenCalledTimes(0);
    } finally {
      parseSpy.mockRestore();
    }
  });

  test("parses a quoted allowed-tools key", () => {
    const candidate = buildSkillCandidate(
      {
        path: "skills/review/SKILL.md",
        text: '---\n"allowed-tools": [Read]\n---\n# Review',
        sizeBytes: 40,
      },
      "acme/skills",
      new Set(),
    );

    expect(candidate.allowedTools).toEqual(["Read"]);
  });

  test("parses YAML once when allowed-tools is present", () => {
    const parseSpy = spyOn(Bun.YAML, "parse");
    try {
      const candidate = buildSkillCandidate(
        {
          path: "skills/review/SKILL.md",
          text: "---\nname: Review\nallowed-tools: [Read, Grep]\n---\n# Review",
          sizeBytes: 62,
        },
        "acme/skills",
        new Set(),
      );

      expect(candidate.allowedTools).toEqual(["Read", "Grep"]);
      expect(parseSpy).toHaveBeenCalledTimes(1);
    } finally {
      parseSpy.mockRestore();
    }
  });

  test.each([
    { frontmatter: "allowed-tools: 7", label: "number" },
    { frontmatter: "allowed-tools: {Read: true}", label: "object" },
    { frontmatter: "allowed_tools: [Read]", label: "underscore key" },
  ])("uses null for an unsupported $label value", ({ frontmatter }) => {
    const candidate = buildSkillCandidate(
      {
        path: "skills/review/SKILL.md",
        text: `---\n${frontmatter}\n---\n# Review`,
        sizeBytes: 80,
      },
      "acme/skills",
      new Set(),
    );

    expect(candidate.allowedTools).toBeNull();
    expect(candidate.allowedToolsTruncated).toBe(false);
  });

  test("caps allowed tools at 50 and reports truncation", () => {
    const tools = Array.from({ length: 51 }, (_, index) => `Tool${index + 1}`).join(", ");
    const candidate = buildSkillCandidate(
      {
        path: "skills/review/SKILL.md",
        text: `---\nallowed-tools: ${tools}\n---\n# Review`,
        sizeBytes: 500,
      },
      "acme/skills",
      new Set(),
    );

    expect(candidate.allowedTools).toEqual([
      "Tool1", "Tool2", "Tool3", "Tool4", "Tool5", "Tool6", "Tool7", "Tool8", "Tool9", "Tool10",
      "Tool11", "Tool12", "Tool13", "Tool14", "Tool15", "Tool16", "Tool17", "Tool18", "Tool19", "Tool20",
      "Tool21", "Tool22", "Tool23", "Tool24", "Tool25", "Tool26", "Tool27", "Tool28", "Tool29", "Tool30",
      "Tool31", "Tool32", "Tool33", "Tool34", "Tool35", "Tool36", "Tool37", "Tool38", "Tool39", "Tool40",
      "Tool41", "Tool42", "Tool43", "Tool44", "Tool45", "Tool46", "Tool47", "Tool48", "Tool49", "Tool50",
    ]);
    expect(candidate.allowedToolsTruncated).toBe(true);
  });

  test("counts long tools that share their first 197 characters as distinct", () => {
    const prefix = "Bash(" + "y".repeat(192);
    const tools = Array.from({ length: 51 }, (_, index) => `  - ${prefix}${index + 1}:*)`).join("\n");
    const candidate = buildSkillCandidate(
      {
        path: "skills/review/SKILL.md",
        text: `---\nallowed-tools:\n${tools}\n---\n# Review`,
        sizeBytes: 11_000,
      },
      "acme/skills",
      new Set(),
    );

    expect(candidate.allowedTools?.length).toBe(50);
    expect(candidate.allowedTools?.[0]).toBe(`Bash(${"y".repeat(192)}...`);
    expect(candidate.allowedToolsTruncated).toBe(true);
  });

  test("caps each allowed tool at 200 characters", () => {
    const candidate = buildSkillCandidate(
      {
        path: "skills/review/SKILL.md",
        text: "---\nallowed-tools:\n  - xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\n---\n# Review",
        sizeBytes: 300,
      },
      "acme/skills",
      new Set(),
    );

    expect(candidate.allowedTools).toEqual([
      "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx...",
    ]);
    expect(candidate.allowedToolsTruncated).toBe(false);
  });
});
