import { describe, expect, test } from "bun:test";
import { closeConnections, connectedMemberships, holdConnection, holdRequest } from "./live-connections";

/** Someone new, so nothing another suite holds open is in the way. */
const someone = () => ({ orgId: crypto.randomUUID(), userId: crypto.randomUUID() });
const isConnected = ({ orgId, userId }: ReturnType<typeof someone>) =>
  connectedMemberships().some((held) => held.orgId === orgId && held.userId === userId);
const bytes = (text: string) => new TextEncoder().encode(text);

describe("the connections a member holds open", () => {
  test("close together, in that workspace only, whatever one of them does", () => {
    const here = someone();
    const elsewhere = { ...here, orgId: crypto.randomUUID() };
    const teammate = { ...here, userId: crypto.randomUUID() };
    const closed: string[] = [];
    holdConnection(here.orgId, here.userId, () => { throw new Error("already gone"); });
    holdConnection(here.orgId, here.userId, () => closed.push("here"));
    holdConnection(elsewhere.orgId, elsewhere.userId, () => closed.push("elsewhere"));
    holdConnection(teammate.orgId, teammate.userId, () => closed.push("teammate"));
    closeConnections(here);
    closeConnections(here);
    expect(closed).toEqual(["here"]);
    expect([here, elsewhere, teammate].map(isConnected)).toEqual([false, true, true]);
    [elsewhere, teammate].forEach(closeConnections);
  });

  test("one that ended by itself is let go of, however often it says so", () => {
    const here = someone();
    let closed = 0;
    const releaseFirst = holdConnection(here.orgId, here.userId, () => { closed += 1; });
    releaseFirst();
    expect(isConnected(here)).toBe(false);
    const release = holdConnection(here.orgId, here.userId, () => { closed += 10; });
    releaseFirst();
    expect(isConnected(here)).toBe(true);
    closeConnections(here);
    release();
    expect([closed, isConnected(here)]).toEqual([10, false]);
  });

  test("a connection of nobody's is never held", () => {
    const { orgId } = someone();
    holdConnection(orgId, null, () => { throw new Error("closed"); })();
    expect(connectedMemberships().some((held) => held.orgId === orgId)).toBe(false);
  });
});

describe("a request passed on to a sandbox", () => {
  test("is held until the last byte of its answer", async () => {
    const here = someone();
    const held = holdRequest(here.orgId, here.userId, new Request("http://preview.test/"));
    expect(await held.body()).toBeUndefined();
    const answer = held.answer(new Response("the page", { status: 203, headers: { "x-from": "sandbox" } }));
    held.done();
    expect(isConnected(here)).toBe(true);
    expect([answer.status, answer.headers.get("x-from"), await answer.text()]).toEqual([203, "sandbox", "the page"]);
    expect(isConnected(here)).toBe(false);
  });

  test("is let go of when its answer has no body, fails, or is given up on by the client", async () => {
    const here = someone();
    const hold = () => holdRequest(here.orgId, here.userId, new Request("http://preview.test/"));
    const bodiless = hold();
    bodiless.answer(new Response(null, { status: 304 }));
    bodiless.done();
    expect(isConnected(here)).toBe(false);
    const failing = hold().answer(new Response(new ReadableStream({ pull: (controller) => controller.error(new Error("sandbox gone")) })));
    await expect(failing.text()).rejects.toThrow("sandbox gone");
    expect(isConnected(here)).toBe(false);
    await hold().answer(new Response(new ReadableStream({}))).body!.cancel();
    expect(isConnected(here)).toBe(false);
  });

  test("ends with the membership while its body is still arriving", async () => {
    const here = someone();
    const arriving = new ReadableStream<Uint8Array>({ start: (controller) => controller.enqueue(bytes("half")) });
    const held = holdRequest(here.orgId, here.userId, new Request("http://preview.test/", { method: "POST", body: arriving }));
    const body = held.body();
    expect([held.membershipEnded(), held.signal.aborted]).toEqual([false, false]);
    closeConnections(here);
    await expect(body).rejects.toThrow();
    expect([held.membershipEnded(), held.signal.aborted]).toEqual([true, true]);
  });

  test("a client that leaves is not a membership that ended", () => {
    const here = someone();
    const client = new AbortController();
    const held = holdRequest(here.orgId, here.userId, new Request("http://preview.test/", { signal: client.signal }));
    client.abort();
    expect([held.membershipEnded(), held.signal.aborted]).toEqual([false, true]);
    held.done();
  });
});
