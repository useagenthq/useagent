import { describe, expect, test } from "bun:test";
import {
  type AdminClient,
  DEFAULT_TEST_DATABASE_URL,
  postgresConnectionHelp,
  recreateTestDatabase,
  testDatabaseName,
  testDatabaseUrl,
} from "./test-database";

type AdminOperation = "terminate" | "drop" | "create";

function fakeAdmin(
  failures: Partial<Record<AdminOperation, unknown>> = {},
  host = "db.test",
  port = 5544,
): {
  admin: AdminClient;
  calls: AdminOperation[];
  ended: () => boolean;
} {
  const calls: AdminOperation[] = [];
  let endCalled = false;
  const run = async (operation: AdminOperation): Promise<unknown> => {
    calls.push(operation);
    if (operation in failures) throw failures[operation];
    return [];
  };
  const admin = Object.assign(
    (_strings: TemplateStringsArray, ..._values: readonly string[]) => run("terminate"),
    {
      unsafe: (sql: string) => run(sql.startsWith("DROP") ? "drop" : "create"),
      end: async () => {
        endCalled = true;
      },
      options: { host: [host], port: [port] },
    },
  );
  return { admin, calls, ended: () => endCalled };
}

function recordingLog(): {
  log: { log: (...values: unknown[]) => void; error: (...values: unknown[]) => void };
  errors: string[];
} {
  const errors: string[] = [];
  return {
    log: {
      log() {},
      error: (...values) => errors.push(values.map(String).join(" ")),
    },
    errors,
  };
}

describe("test database selection", () => {
  test("prepare-db resets the database TEST_DATABASE_URL points at, not a hardcoded name", () => {
    const url = "postgres://postgres@127.0.0.1:5433/useagent_fix_test_f";
    expect(testDatabaseUrl({ TEST_DATABASE_URL: url })).toBe(url);
    expect(testDatabaseName(testDatabaseUrl({ TEST_DATABASE_URL: url }))).toBe("useagent_fix_test_f");
  });

  test("falls back to the stock local database when the variable is unset or blank", () => {
    expect(testDatabaseUrl({})).toBe(DEFAULT_TEST_DATABASE_URL);
    expect(testDatabaseUrl({ TEST_DATABASE_URL: "  " })).toBe(DEFAULT_TEST_DATABASE_URL);
    expect(testDatabaseName(DEFAULT_TEST_DATABASE_URL)).toBe("useagent_test");
  });

  test("refuses names that are not plain identifiers before they reach DROP DATABASE", () => {
    expect(() => testDatabaseName("postgres://postgres@localhost:5432/")).toThrow(/plain database identifier/);
    expect(() => testDatabaseName("postgres://postgres@localhost:5432/a%20b")).toThrow(/plain database identifier/);
    expect(() => testDatabaseName("postgres://postgres@localhost:5432/x;drop")).toThrow(/plain database identifier/);
    expect(() => testDatabaseName("not a url")).toThrow(/valid URL/);
  });
});

describe("Postgres connection guidance", () => {
  test("names every resolved host and port", () => {
    expect(postgresConnectionHelp(
      ["db-1.example.test", "db-2.example.test"],
      [5544, 5545],
    )).toBe(
      "Backend tests could not reach Postgres at db-1.example.test:5544, db-2.example.test:5545.\n" +
      "Start a local Postgres with pgvector. If you created the useagent-pg container before:\n" +
      "  docker start useagent-pg\n" +
      "Otherwise create it:\n" +
      "  docker run -d --name useagent-pg -p 127.0.0.1:5432:5432 \\\n" +
      "    -e POSTGRES_HOST_AUTH_METHOD=trust pgvector/pgvector:pg16\n" +
      "Or point the tests at another Postgres server:\n" +
      "  TEST_ADMIN_URL     the admin connection that creates the test database\n" +
      "  TEST_DATABASE_URL  the database the suite runs against",
    );
  });

  test("wraps resolved IPv6 hosts in brackets", () => {
    expect(postgresConnectionHelp(["::1"], [6432])).toContain(
      "Backend tests could not reach Postgres at [::1]:6432.",
    );
  });

  test("does not wrap an already bracketed IPv6 host again", () => {
    expect(postgresConnectionHelp(["[::1]"], [5432])).toContain(
      "Backend tests could not reach Postgres at [::1]:5432.",
    );
  });

  test("uses plain variable guidance without an em dash", () => {
    const help = postgresConnectionHelp(["localhost"], [5432]);
    expect(help).toContain("TEST_ADMIN_URL     the admin connection that creates the test database");
    expect(help).toContain("TEST_DATABASE_URL  the database the suite runs against");
    expect(help).not.toContain("—");
  });
});

describe("test database recreation", () => {
  test("terminates connections, drops, and creates the database", async () => {
    const { admin, calls, ended } = fakeAdmin();
    const { log, errors } = recordingLog();

    expect(await recreateTestDatabase(admin, "useagent_test", log)).toBe(true);
    expect(calls).toEqual(["terminate", "drop", "create"]);
    expect(ended()).toBe(true);
    expect(errors).toEqual([]);
  });

  test("continues when terminating connections fails for another reason", async () => {
    const terminateError = Object.assign(new Error("permission denied"), { code: "42501" });
    const { admin, calls, ended } = fakeAdmin({ terminate: terminateError });
    const { log, errors } = recordingLog();

    expect(await recreateTestDatabase(admin, "useagent_test", log)).toBe(true);
    expect(calls).toEqual(["terminate", "drop", "create"]);
    expect(ended()).toBe(true);
    expect(errors).toEqual([]);
  });

  test("reports a connection failure while terminating connections", async () => {
    const connectionError = Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
    const { admin, calls, ended } = fakeAdmin({ terminate: connectionError }, "db.example", 6432);
    const { log, errors } = recordingLog();

    expect(await recreateTestDatabase(admin, "useagent_test", log)).toBe(false);
    expect(calls).toEqual(["terminate"]);
    expect(errors[0]?.split("\n")[0]).toBe(
      "Backend tests could not reach Postgres at db.example:6432.",
    );
    expect(ended()).toBe(true);
  });

  test("rethrows the same non-connection error from DROP", async () => {
    const dropError = Object.assign(new Error("invalid authorization"), { code: "28000" });
    const { admin, calls, ended } = fakeAdmin({ drop: dropError });
    const { log, errors } = recordingLog();

    await expect(recreateTestDatabase(admin, "useagent_test", log)).rejects.toBe(dropError);
    expect(calls).toEqual(["terminate", "drop"]);
    expect(errors).toEqual([]);
    expect(ended()).toBe(true);
  });

  test("reports a connection failure from CREATE", async () => {
    const connectionError = Object.assign(new Error("timed out"), { code: "CONNECT_TIMEOUT" });
    const { admin, calls, ended } = fakeAdmin({ create: connectionError });
    const { log, errors } = recordingLog();

    expect(await recreateTestDatabase(admin, "useagent_test", log)).toBe(false);
    expect(calls).toEqual(["terminate", "drop", "create"]);
    expect(errors[0]?.split("\n")[0]).toBe(
      "Backend tests could not reach Postgres at db.test:5544.",
    );
    expect(ended()).toBe(true);
  });
});

test("prepare-db prints guidance without a stack trace when Postgres is unreachable", async () => {
  const listener = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: { data() {} },
  });
  const unusedPort = listener.port;
  listener.stop(true);

  const child = Bun.spawn({
    cmd: [process.execPath, "run", new URL("./prepare-db.ts", import.meta.url).pathname],
    cwd: new URL("..", import.meta.url).pathname,
    env: {
      ...process.env,
      TEST_ADMIN_URL: `postgres://postgres@127.0.0.1:${unusedPort}/postgres`,
      TEST_DATABASE_URL: `postgres://postgres@127.0.0.1:${unusedPort}/useagent_test`,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, 5_000);
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  clearTimeout(timeout);

  expect(timedOut).toBe(false);
  expect(exitCode).not.toBe(0);
  expect(stderr).toContain(`Backend tests could not reach Postgres at 127.0.0.1:${unusedPort}.`);
  expect(stderr).toContain("TEST_ADMIN_URL     the admin connection that creates the test database");
  expect(stderr).toContain("TEST_DATABASE_URL  the database the suite runs against");
  expect(`${stdout}${stderr}`).not.toContain("    at ");
}, 10_000);
