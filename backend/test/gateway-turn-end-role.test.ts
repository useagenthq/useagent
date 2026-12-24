import { expect, test } from "bun:test";
import { sql, type SQL } from "drizzle-orm";
import { db } from "../src/db/client";
import { GATEWAY_GRANTS } from "../src/db/gateway-grants";
import { runs } from "../src/db/schema";
import { notInOrg } from "../src/provider-connections/repo";
import { turnEndRecorded } from "../src/runs/turn-liveness";
import "./helpers"; // boots src/index -> migrate

// Every model and tool call reads whether the turn's end is recorded and whether
// its person is in the workspace, as the gateway's restricted role. Without the
// manifest's grants on commands and member each of them would fail with 42501;
// with them the role reads those columns alone.

/** What the role is answered for a statement, or for a condition on runs, under the manifest's grants on runs, commands and member. */
async function asRestrictedRole(read: string | SQL): Promise<string> {
  const role = `gateway_turn_end_${crypto.randomUUID().replaceAll("-", "")}`;
  const rollback = new Error("rollback the isolated role fixture");
  let answer = "";
  // CREATE ROLE and its grants are transactional: nothing here outlives the test.
  await expect(db.transaction(async (tx) => {
    await tx.execute(sql.raw(`CREATE ROLE "${role}" NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE`));
    await tx.execute(sql.raw(`GRANT USAGE ON SCHEMA public TO "${role}"`));
    for (const grant of GATEWAY_GRANTS.filter((entry) => / ON (runs|commands|member)[ ,]/.test(entry))) {
      await tx.execute(sql.raw(grant.replaceAll("useagent_gateway", `"${role}"`)));
    }
    await tx.execute(sql.raw(`SET LOCAL ROLE "${role}"`));
    try {
      await (typeof read === "string"
        ? tx.execute(sql.raw(read))
        : tx.select({ id: runs.id }).from(runs).where(read).limit(1));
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
  expect(await asRestrictedRole(turnEndRecorded(runs.id))).toBe("allowed");
  expect(await asRestrictedRole("select payload from commands limit 1")).toMatch(/permission denied for table commands/);
  expect(await asRestrictedRole("select actor_id from commands limit 1")).toMatch(/permission denied for table commands/);
});

test("the gateway's role reads who is in a workspace, and nothing else of a membership", async () => {
  expect(await asRestrictedRole(notInOrg(runs.orgId, runs.userId))).toBe("allowed");
  expect(await asRestrictedRole("select role from member limit 1")).toMatch(/permission denied for table member/);
  expect(await asRestrictedRole("delete from member")).toMatch(/permission denied for table member/);
});
