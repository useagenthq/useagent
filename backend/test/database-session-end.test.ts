import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import postgres from "postgres";
import { testDatabaseUrl } from "./test-database";

// The database ends a session that is in a transaction: pg_terminate_backend,
// an idle_in_transaction_session_timeout, a restart or a failover. The
// transaction rejects, and nothing it sends afterwards is written: not on the
// closed connection, where postgres.js 3.4.9 threw an uncaught TypeError that
// takes the server process down, and not on the session the pool opens on that
// connection next, where it would run outside the transaction. The driver
// carries a patch for this (patches/postgres@3.4.9.patch).

// The suite's own database, also when this file runs without the backend's preload.
const url = testDatabaseUrl();
const admin = postgres(url, { max: 2 });
afterAll(() => admin.end({ timeout: 1 }));

const rejection = (work: Promise<unknown>) => work.then(() => null, (error: unknown) => error);
const codeOf = (error: unknown) => (error as { code?: unknown } | null)?.code;

/** Polls `check` until it holds, and fails past the deadline. */
async function until(what: string, check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}

describe("a transaction whose session the database ends", () => {
  // One connection, so every statement after the end reaches the connection the session lived on.
  let pool: postgres.Sql;
  beforeEach(() => {
    pool = postgres(url, { max: 1 });
  });
  afterEach(() => pool.end({ timeout: 1 }));

  /** `body` in a transaction on the pool's connection, run once the transaction knows its backend.
   *  `failure` is what the transaction rejected with (null once it committed), observed from the start. */
  function transaction(body: (tx: postgres.TransactionSql) => Promise<unknown>) {
    const { promise: pid, resolve: started } = Promise.withResolvers<number>();
    const { promise: finished, resolve: finish } = Promise.withResolvers<void>();
    const failure = rejection(pool.begin(async (tx) => {
      try {
        const [row] = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
        started(row!.pid);
        await body(tx);
      } finally {
        finish();
      }
    }));
    return { pid, finished, failure };
  }

  /** The pool answers statements again; one with a parameter is described first on a new session. */
  async function servesTheNextQueries(): Promise<void> {
    for (const n of [1, 2]) {
      const [row] = await pool<{ n: number }[]>`select ${n}::int as n`;
      expect({ ...row }).toEqual({ n });
    }
  }

  test("ended while a statement runs: it rejects, nothing escapes, and the pool serves the next queries", async () => {
    const holder = postgres(url, { max: 1 });
    try {
      await holder`select pg_advisory_lock(424301)`;
      const { pid, failure } = transaction((tx) => tx`select pg_advisory_xact_lock(424301)`);
      const backend = await pid;
      await until("the statement to wait on the lock", async () =>
        (await admin`select 1 from pg_stat_activity where pid = ${backend} and wait_event_type = 'Lock'`).length > 0);
      await admin`select pg_terminate_backend(${backend})`;
      expect(codeOf(await failure)).toBe("CONNECTION_CLOSED");
      await servesTheNextQueries();
    } finally {
      await holder.end({ timeout: 1 });
    }
  });

  test("ended while it sits idle: its next statement rejects, nothing escapes, and the pool serves the next queries", async () => {
    const { promise: resume, resolve: go } = Promise.withResolvers<void>();
    let next: unknown;
    const { pid, finished, failure } = transaction(async (tx) => {
      await resume;
      next = await rejection(tx`select 1`);
    });
    await admin`select pg_terminate_backend(${await pid})`;
    expect(codeOf(await failure)).toBe("CONNECTION_CLOSED");
    go();
    await finished;
    expect(codeOf(next)).toBe("CONNECTION_CLOSED");
    await servesTheNextQueries();
  });

  test("ended by the idle-in-transaction timeout: a statement sent after the pool opened a new session never runs outside it", async () => {
    const table = `ended_session_probe_${crypto.randomUUID().slice(0, 8)}`;
    await admin`create table ${admin(table)} (id int)`;
    const { promise: resume, resolve: go } = Promise.withResolvers<void>();
    let next: unknown;
    const { finished, failure } = transaction(async (tx) => {
      await tx`select set_config('idle_in_transaction_session_timeout', '200ms', true)`;
      await resume;
      next = await rejection(tx`insert into ${tx(table)} values (1)`);
    });
    try {
      expect(codeOf(await failure)).toBe("CONNECTION_CLOSED");
      await servesTheNextQueries(); // the pool's one connection is on a new session now
      go();
      await finished;
      expect(codeOf(next)).toBe("CONNECTION_CLOSED");
      expect(await admin`select id from ${admin(table)}`).toHaveLength(0);
      await servesTheNextQueries();
    } finally {
      go();
      await admin`drop table if exists ${admin(table)}`;
    }
  });
});
