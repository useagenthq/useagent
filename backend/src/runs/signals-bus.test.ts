import { expect, spyOn, test } from "bun:test";
import { publishOrgChange, subscribeOrg, type OrgChange } from "./org-signals";
import { publishThreadChange, subscribeThread, type ThreadChange } from "./thread-signals";

test("thread signal publication preserves its guarded listener log", () => {
  const threadId = "signal-thread";
  const change: ThreadChange = { runId: "signal-run", kind: "created" };
  const error = new Error("thread listener failed");
  const seen: ThreadChange[] = [];
  const logged = spyOn(console, "error").mockImplementation(() => {});
  const offThrowing = subscribeThread(threadId, () => { throw error; });
  const offLater = subscribeThread(threadId, (value) => seen.push(value));
  try {
    expect(() => publishThreadChange(threadId, change)).not.toThrow();
    expect(seen).toEqual([change]);
    expect(logged).toHaveBeenCalledTimes(1);
    expect(logged).toHaveBeenCalledWith(
      "[thread-signals] listener threw for thread signal-thread:",
      error,
    );
  } finally {
    offThrowing();
    offLater();
    logged.mockRestore();
  }
});

test("org signal publication preserves its guarded listener log", () => {
  const orgId = "signal-org";
  const change: OrgChange = {
    type: "run",
    action: "created",
    runId: "signal-run",
    threadId: "signal-thread",
  };
  const error = new Error("org listener failed");
  const seen: OrgChange[] = [];
  const logged = spyOn(console, "error").mockImplementation(() => {});
  const offThrowing = subscribeOrg(orgId, () => { throw error; });
  const offLater = subscribeOrg(orgId, (value) => seen.push(value));
  try {
    expect(() => publishOrgChange(orgId, change)).not.toThrow();
    expect(seen).toEqual([change]);
    expect(logged).toHaveBeenCalledTimes(1);
    expect(logged).toHaveBeenCalledWith(
      "[org-signals] listener threw for org signal-org:",
      error,
    );
  } finally {
    offThrowing();
    offLater();
    logged.mockRestore();
  }
});
