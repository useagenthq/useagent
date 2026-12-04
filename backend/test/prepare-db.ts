/**
 * Prepare the isolated test database. Run once before `bun test` (see the
 * "test" script in package.json). Idempotent — safe to run repeatedly.
 *
 * DROP + CREATE the suite's database (via the postgres client; psql is unusable
 * on this machine, it hangs on a macOS permission dialog), then leave it EMPTY.
 * The schema is built by the same committed Drizzle migrations the server runs
 * at boot: importing `src/index` (which every test does, via helpers) runs
 * `migrate()` before any test executes. This exercises the real migration path
 * instead of a drizzle-kit `push`, so a schema drift would fail the suite.
 *
 * Which database: the name comes from TEST_DATABASE_URL (default
 * `useagent_test` on localhost:5432), the same variable `preload.ts` points the
 * suite at, so the database that is reset is always the one the tests use. The
 * admin connection comes from TEST_ADMIN_URL.
 *
 * The knowledge module owns its own tables and creates them lazily at first use
 * (store.ts `ready()`), so they need no step here.
 */
import postgres from "postgres";
import {
  recreateTestDatabase,
  testDatabaseName,
  testDatabaseUrl,
} from "./test-database";

const ADMIN_URL =
  process.env.TEST_ADMIN_URL ?? "postgres://postgres@localhost:5432/postgres";
const TEST_URL = testDatabaseUrl();
const TEST_DB = testDatabaseName(TEST_URL);

const admin = postgres(ADMIN_URL, { max: 1 });
if (!(await recreateTestDatabase(admin, TEST_DB))) process.exitCode = 1;
