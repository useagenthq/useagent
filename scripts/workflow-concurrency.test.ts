import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

type Context = Record<string, unknown>;

const ROOT = resolve(import.meta.dir, "..");
const workflows = ["ci.yml", "a11y.yml", "desktop-smoke.yml"];
const groupLinePattern = /^\s*group:\s*(\S.*?)\s*$/m;
const expressionPattern = /\$\{\{\s*([^{}]+?)\s*\}\}/g;
const propertyPath = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/;

function workflowPath(workflow: string): string {
  return resolve(ROOT, ".github", "workflows", workflow);
}

function readGroup(workflow: string): string {
  const path = workflowPath(workflow);
  expect(existsSync(path), `${path} exists`).toBe(true);
  const match = readFileSync(path, "utf8").match(groupLinePattern);
  expect(match, `group line found in ${path}`).not.toBeNull();
  return match![1]!;
}

function property(path: string, context: Context): unknown {
  let value: unknown = context;
  for (const part of path.split(".")) {
    if (typeof value !== "object" || value === null || !(part in value)) return undefined;
    value = (value as Record<string, unknown>)[part];
  }
  return value;
}

function evaluate(template: string, context: Context): string {
  let expressions = 0;
  const result = template.replace(expressionPattern, (_expression, body: string) => {
    expressions += 1;
    const paths = body.trim().split(/\s+\|\|\s+/);
    if (paths.length > 3 || paths.some((path) => !propertyPath.test(path))) {
      throw new Error(`Unsupported expression: \${{ ${body} }}`);
    }
    const value = paths.map((path) => property(path, context)).find(Boolean);
    if (typeof value !== "string" && typeof value !== "number") {
      throw new Error(`Expression did not resolve: \${{ ${body} }}`);
    }
    return String(value);
  });
  if (expressions === 0 || result.includes("${{")) {
    throw new Error(`Unsupported group template: ${template}`);
  }
  return result;
}

function push(ref: string): Context {
  return {
    github: {
      workflow: "CI",
      repository: "useagenthq/useagent",
      ref_name: ref,
      event: {},
    },
  };
}

function pullRequest(repository: string | null, ref: string, number = 1): Context {
  return {
    github: {
      workflow: "CI",
      repository: "useagenthq/useagent",
      ref_name: ref,
      event: {
        pull_request: {
          number,
          head: { repo: repository === null ? null : { full_name: repository }, ref },
        },
      },
    },
  };
}

test("the evaluator rejects expressions other than up to three property paths", () => {
  expect(() => evaluate("${{ github.ref_name == 'main' }}", push("main"))).toThrow("Unsupported expression");
  expect(() => evaluate("${{ a || b || c || d }}", {})).toThrow("Unsupported expression");
});

for (const workflow of workflows) {
  describe(workflow, () => {
    test("has a readable workflow and concurrency group", () => {
      expect(readGroup(workflow)).not.toBeEmpty();
    });

    test("separates same-named branches from different forks", () => {
      const group = readGroup(workflow);
      expect(evaluate(group, pullRequest("alice/useagent", "patch-1")))
        .not.toBe(evaluate(group, pullRequest("bob/useagent", "patch-1")));
    });

    test("separates a fork's main from a push to main", () => {
      const group = readGroup(workflow);
      expect(evaluate(group, pullRequest("carol/useagent", "main")))
        .not.toBe(evaluate(group, push("main")));
    });

    test("collapses a same-repository v2 pull request and push", () => {
      const group = readGroup(workflow);
      expect(evaluate(group, pullRequest("useagenthq/useagent", "v2")))
        .toBe(evaluate(group, push("v2")));
    });

    test("separates a deleted-fork pull request from a push to main", () => {
      const group = readGroup(workflow);
      expect(evaluate(group, pullRequest(null, "main", 42)))
        .not.toBe(evaluate(group, push("main")));
    });
  });
}
