import { expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { db } from "../src/db/client";
import { GATEWAY_GRANTS } from "../src/db/gateway-grants";
import { runs } from "../src/db/schema";
import { turnEndRecorded } from "../src/runs/turn-liveness";
import "./helpers"; // boots src/index -> migrate

// Every model and tool call reads whether the turn's end is recorded, as the
// gateway's restricted role. Without the manifest's grant on commands each of
// them would fail with 42501; with it the role reads those two columns alone.

/** What the role is answered for `read`, under the manifest's grants on runs and commands. */
async function asRestrictedRole(read: string): Promise<string> {
  const role = `gateway_turn_end_${crypto.randomUUID().replaceAll("-", "")}`;
  const rollback = new Error("rollback the isolated role fixture");
  let answer = "";
  // CREATE ROLE and its grants are transactional: nothing here outlives the test.
  await expect(db.transaction(async (tx) => {
    await tx.execute(sql.raw(`CREATE ROLE "${role}" NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE`));
    await tx.execute(sql.raw(`GRANT USAGE ON SCHEMA public TO "${role}"`));
    for (const grant of GATEWAY_GRANTS.filter((entry) => / ON (runs|commands)[ ,]/.test(entry))) {
      await tx.execute(sql.raw(grant.replaceAll("useagent_gateway", `"${role}"`)));
    }
    await tx.execute(sql.raw(`SET LOCAL ROLE "${role}"`));
    try {
      await (read === "the turn's end"
        ? tx.select({ id: runs.id }).from(runs).where(turnEndRecorded(runs.id)).limit(1)
        : tx.execute(sql.raw(read)));
      answer = "allowed";
    } catch (error) {
      const cause = (error as { cause?: unknown }).cause;
      answer = String(cause instanceof Error ? cause.message : error);
    }
    throw rollback;
  })).rejects.toBe(rollback);
  return answer;
}

test("the gateway's role reads whether a turn's end is recorded, and nothing else of a command", async () => {
  expect(await asRestrictedRole("the turn's end")).toBe("allowed");
  expect(await asRestrictedRole("select payload from commands limit 1")).toMatch(/permission denied for table commands/);
  expect(await asRestrictedRole("select actor_id from commands limit 1")).toMatch(/permission denied for table commands/);
});
