import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { CLOSE_NOT_CONFIGURED, CLOSE_TOKEN_REJECTED, composeLocalSandboxId, Mux, PROTOCOL_VERSION } from "@useagent/runner-protocol";
import { db } from "../src/db/client";
import { commands, runners, runs, threadRelationships } from "../src/db/schema";
import * as desktop from "../src/engines/desktop";
import { forgetLiveThreadSandbox, rememberLiveThreadSandbox } from "../src/engines/sandbox-runtime";
import { env } from "../src/env";
import { reconcileFleetOnce } from "../src/fleet/reconciler";
import type { AppEnv } from "../src/http";
import server from "../src/index";
import { mintToolToken } from "../src/knowledge/gateway/token";
import { createPortProxyRoutes, type PortProxyDeps } from "../src/runs/port-proxy";
import { previewViewPrefix } from "../src/runs/preview-capability";
import { resolveSandboxBindingForSandbox } from "../src/sandboxes/binding";
import type { SandboxHandle } from "../src/sandboxes/provider";
import * as connections from "../src/security/live-connections";
import * as ending from "../src/security/membership-ended";
import { errorMessage } from "../src/util/error-message";
import * as worker from "../src/worker";
import { afterStop, ENDINGS, membershipGone, people, runningTurn, statusesOf } from "./former-member";
import { CookieJar, fetchApi, json, uid, userIdOf } from "./helpers";
import { ensureMember } from "./members";

// What a person holds open in a workspace ends with their membership there, at
// once: the streams, the terminal, the desktop, the previews and the link of
// their own computer close, and their turns stop with what they delegated.
// Their teammates and their other workspaces notice nothing.

const IMAGE = { SANDBOX_IMAGE_REF: "ghcr.io/example/sandbox:test", SANDBOX_IMAGE_DIGEST: `sha256:${"a".repeat(64)}` };
const bytes = (text: string) => new TextEncoder().encode(text);

/** The app on a real port, for the sockets. */
const app = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: server.fetch, websocket: server.websocket });
/** What the model's provider saw of the one request made to it. */
let model: "not asked" | "asked" | "left" = "not asked";
/** A model that says nothing but that it is still at work. */
const quietModel = () => new Response(new ReadableStream<Uint8Array>({
  start() { model = "asked"; },
  async pull(controller) { await Bun.sleep(20); controller.enqueue(bytes(": still at work\n\n")); },
  cancel() { model = "left"; },
}), { headers: { "content-type": "text/event-stream" } });
/** What the sandbox serves: a page that never finishes loading, and the desktop's socket. */
const box = Bun.serve({
  hostname: "127.0.0.1", port: 0, idleTimeout: 0,
  fetch(request, listening) {
    if (listening.upgrade(request)) return undefined;
    if (new URL(request.url).pathname === "/model/chat/completions") return quietModel();
    return new Response(new ReadableStream<Uint8Array>({ start: (controller) => controller.enqueue(bytes("first")) }));
  },
  websocket: { open: (socket) => void socket.send("first frame"), message() {} },
});
let shellsEnded = 0;
const sandbox = {
  id: "box",
  getPreviewLink: async () => ({ url: box.url.origin }),
  process: {
    createPty: async () => ({
      waitForConnection: async () => {}, waitForTermination: () => new Promise(() => {}),
      sendInput: async () => {}, resize: async () => {}, disconnect: async () => {}, kill: async () => { shellsEnded += 1; },
    }),
  },
} as unknown as SandboxHandle;
const readied = spyOn(desktop, "ensureSandboxDesktopView").mockResolvedValue({
  available: true, browserTools: false, home: "/home/box", workdir: "/home/box/work", browserExecutable: null,
});
const served: string[] = [];
/** What a test has opened closes with it. */
const opened: (() => void)[] = [];
afterEach(() => { for (const close of opened.splice(0)) close(); });
beforeAll(() => { Object.assign(process.env, IMAGE); });
afterAll(() => {
  for (const name of Object.keys(IMAGE)) delete process.env[name];
  for (const threadId of served) forgetLiveThreadSandbox(threadId);
  readied.mockRestore();
  app.stop(true);
  box.stop(true);
});

/** Whether a connection has ended yet. */
type Ended = () => boolean;
type Open = Record<string, Ended>;

/** Reads a streamed answer until it ends. */
async function reading(answer: Promise<Response>): Promise<Ended> {
  const response = await answer;
  expect(response.status).toBe(200);
  let ended = false;
  const leaving = new AbortController();
  opened.push(() => leaving.abort());
  void response.body!.pipeTo(new WritableStream(), { signal: leaving.signal }).catch(() => {}).finally(() => { ended = true; });
  return () => ended;
}

/** A socket that said `ready`. */
async function socket(path: string, headers: Record<string, string>, ready: string): Promise<Ended> {
  const ws = new WebSocket(`${app.url.origin.replace("http", "ws")}${path}`, { headers });
  opened.push(() => ws.close());
  let ended = false;
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  ws.onmessage = ({ data }) => { if (String(data).includes(ready)) resolve(); };
  ws.onclose = () => { ended = true; reject(new Error(`${path} closed before it was ready`)); };
  await promise;
  return () => ended;
}

/** A computer says hello with its key. The answer is a welcome, or the code its link was closed with; once welcomed it answers a log that goes on. */
async function linked({ id, token }: { readonly id: string; readonly token: string }) {
  const ws = new WebSocket(`${app.url.origin.replace("http", "ws")}/api/internal/runners/link`, { headers: { authorization: `Bearer ${token}` } });
  opened.push(() => ws.close());
  ws.binaryType = "arraybuffer";
  let closedWith: number | null = null;
  const { promise, resolve } = Promise.withResolvers<"welcome" | number>();
  const mux = new Mux("runner", { send: (message) => ws.send(message) }, {
    onWelcome: () => resolve("welcome"),
    onStreamOpen: (_target, stream) => { void stream.write(bytes("a line")); },
  });
  ws.onmessage = ({ data }) => mux.receive(data as string | ArrayBuffer);
  ws.onclose = ({ code }) => { closedWith = code; resolve(code); };
  ws.onopen = () => mux.send({
    t: "hello", runnerId: id, version: "0.1.0", protocol: PROTOCOL_VERSION, backend: "docker", platform: "darwin-arm64",
    capacity: { cpu: 4, memoryMb: 8192, sandboxes: 0 }, logins: [], imageDigest: IMAGE.SANDBOX_IMAGE_DIGEST,
  });
  return { id, token, answer: await promise, link: () => closedWith !== null, closedWith: () => closedWith };
}

/** Someone's own computer, linked to the workspace `cookies` is in. */
async function computer(cookies: string) {
  const { status, body } = await json<{ runnerId: string; token: string }>("/api/runners/enrol", {
    method: "POST", cookies, body: { name: "Laptop", platform: "darwin-arm64" },
  });
  expect(status).toBe(201);
  const machine = await linked({ id: body.runnerId, token: body.token });
  expect(machine.answer).toBe("welcome");
  return machine;
}

/** What the door to the sandbox image answers a computer's key. */
const imageDoor = async (token: string) => (await fetchApi("/v2/token", { headers: { authorization: `Basic ${btoa(`runner:${token}`)}` } })).status;

/** Whose computer a chat that ran in this sandbox finds, or why it finds none. */
async function chatFinds(sandboxId: string): Promise<string | null> {
  try {
    return (await resolveSandboxBindingForSandbox(sandboxId)).userId;
  } catch (error) {
    return errorMessage(error);
  }
}

/** Everything one person can hold open to a thread. */
async function holdOpen(cookies: string, orgId: string, userId: string, threadId: string): Promise<Open> {
  served.push(threadId);
  rememberLiveThreadSandbox(threadId, sandbox);
  const view = (kind: "port" | "desktop", port: number) => previewViewPrefix(`/api/${kind}-proxy`, { orgId, userId, threadId, port, kind });
  return {
    changes: await reading(fetchApi("/api/runs/changes", { cookies })),
    "run events": await reading(fetchApi(`/api/runs/${threadId}/events`, { cookies })),
    "thread events": await reading(fetchApi(`/api/runs/${threadId}/thread-events`, { cookies })),
    terminal: await socket(`/api/runs/${threadId}/terminal`, { cookie: cookies, origin: new URL(env.FRONTEND_ORIGIN).origin }, "connected to sandbox"),
    desktop: await socket(`${view("desktop", 6080)}/websockify`, {}, "first frame"),
    "desktop page": await reading(fetchApi(`${view("desktop", 6080)}/app/ui.js`)),
    preview: await reading(fetchApi(`${view("port", 3000)}/live`)),
  };
}

/** The connections still open once those that should end had their time. */
async function stillOpen(open: Open, waitMs: number): Promise<string[]> {
  const until = Date.now() + waitMs;
  const names = () => Object.keys(open).filter((name) => !open[name]!());
  while (names().length > 0 && Date.now() < until) await Bun.sleep(25);
  return names();
}

/** The person's own session in another workspace of theirs. */
async function sessionIn(email: string, orgId: string): Promise<string> {
  const jar = new CookieJar();
  jar.absorb(await fetchApi("/api/auth/sign-in/email", { method: "POST", body: { email, password: "password-1234" } }));
  jar.absorb(await fetchApi("/api/auth/organization/set-active", { method: "POST", cookies: jar.header(), body: { organizationId: orgId } }));
  return jar.header();
}

/** The person at work with everything open, beside a teammate who has the same thread open. */
async function atWork(label: string) {
  const all = await people(label);
  const { owner, person, userId, here, elsewhere } = all;
  const ownerId = await userIdOf(owner);
  const mates = await runningTurn(here.orgId, ownerId);
  const machines = { theirs: await computer(person.cookies), mates: await computer(owner.cookies) };
  // A turn of theirs in a teammate's thread works on the teammate's computer.
  const onMates = await runningTurn(here.orgId, userId, { sandboxId: composeLocalSandboxId(machines.mates.id, "c1"), sandboxProvider: "local" });
  const target = Buffer.from(JSON.stringify({ kind: "logs.follow", sandboxId: "c1" })).toString("base64url");
  const token = mintToolToken({ orgId: here.orgId, userId, threadId: onMates, runId: onMates }, 60_000);
  const theirs: Open = {
    ...await holdOpen(person.cookies, here.orgId, userId, mates),
    "own computer": machines.theirs.link,
    "tool stream to a computer": await socket(
      `/api/internal/runners/bridge/stream?runnerId=${machines.mates.id}&target=${target}`, { authorization: `Bearer ${token}` }, "opened",
    ),
  };
  const others: Open = { ...await holdOpen(owner.cookies, here.orgId, ownerId, mates), "own computer": machines.mates.link };
  const away = await sessionIn(person.email, elsewhere.orgId);
  const awayMachine = await computer(away);
  const abroad: Open = { ...await holdOpen(away, elsewhere.orgId, userId, elsewhere.id), "own computer": awayMachine.link };
  return { ...all, mates, onMates, machines, awayMachine, theirs, others, abroad };
}

const machineStatus = async (id: string) => (await db.select({ status: runners.status }).from(runners).where(eq(runners.id, id)))[0]?.status;

describe("what a person holds in a workspace", () => {
  for (const [how, end] of Object.entries(ENDINGS)) {
    test(`${how}: every connection closes, every turn of theirs stops and their computer no longer serves it; teammates and their other workspace notice nothing`, async () => {
      const all = await atWork(`former-open-${how}`);
      const { owner, here, elsewhere, userId, mates, onMates, machines, awayMachine, theirs, others, abroad } = all;
      const servers = await runningTurn(here.orgId, null);
      const queued = await runningTurn(here.orgId, userId, { status: "queued" });
      // Their turn handed two parts to threads of their own, and a teammate has replied in both.
      const part = await runningTurn(here.orgId, userId);
      const donePart = await runningTurn(here.orgId, userId, { status: "completed" });
      const family = { orgId: here.orgId, familyThreadId: here.id, title: "A part", sourceRunId: here.id };
      await db.insert(threadRelationships).values([
        { ...family, threadId: here.id, kind: "root" },
        { ...family, threadId: part, parentThreadId: here.id, kind: "delegated" },
        { ...family, threadId: donePart, parentThreadId: here.id, kind: "delegated" },
      ]);
      const ownerId = await userIdOf(owner);
      const queuedReply = await runningTurn(here.orgId, ownerId, { threadId: part, parentRunId: part, status: "queued" });
      const reply = await runningTurn(here.orgId, ownerId, { threadId: donePart, parentRunId: donePart });

      const shellsBefore = shellsEnded;
      const cleanUp = spyOn(ending, "endFormerMembersWork");
      expect((await end(all)).status).toBe(200);
      // The answer did not wait for it; what must go on is only proven once it is over.
      await cleanUp.mock.results[0]!.value;
      cleanUp.mockRestore();
      const open = await stillOpen(theirs, 8_000);
      expect(shellsEnded - shellsBefore).toBe(1);
      const stopped = { turn: here.id, "turn on a teammate's computer": onMates, queued, part };
      const untouched = { mates, servers, elsewhere: elsewhere.id, reply, queuedReply };
      expect({ open, stopped: await statusesOf(stopped) }).toEqual({
        open: [],
        stopped: { turn: "failed", "turn on a teammate's computer": "failed", queued: "failed", part: "failed" },
      });
      const [cancel] = await db.select({ actorId: commands.actorId }).from(commands).where(and(eq(commands.runId, here.id), eq(commands.kind, "run.cancel")));
      expect(cancel?.actorId).toBe("system:membership-ended");

      expect(await statusesOf(untouched)).toEqual({ mates: "running", servers: "running", elsewhere: "running", reply: "running", queuedReply: "queued" });
      expect(await stillOpen(others, 0)).toEqual(Object.keys(others));
      expect(await stillOpen(abroad, 0)).toEqual(Object.keys(abroad));
      expect(await machineStatus(awayMachine.id)).toBe("online");

      // Invited again, they work at once.
      await ensureMember(here.orgId, userId);
      const back = await sessionIn(all.person.email, here.orgId);
      const again = await holdOpen(back, here.orgId, userId, mates);
      expect(await stillOpen(again, 0)).toEqual(Object.keys(again));
    }, 60_000);

    test(`${how}: their computer serves the workspace no more, and once they are invited again it is back with the key it kept`, async () => {
      const all = await people(`former-computer-${how}`);
      const { person, here, userId } = all;
      const machine = await computer(person.cookies);
      const sandboxId = composeLocalSandboxId(machine.id, "c1");
      await runningTurn(here.orgId, userId, { status: "completed", sandboxId, sandboxProvider: "local", sandboxCredential: "user" });
      const tried = async () => ({ hello: (await linked(machine)).answer, image: await imageDoor(machine.token), chat: await chatFinds(sandboxId) });

      expect((await end(all)).status).toBe(200);
      expect(await stillOpen({ link: machine.link }, 8_000)).toEqual([]);
      while ((await machineStatus(machine.id)) === "online") await Bun.sleep(5);
      const out = { link: machine.closedWith(), ...await tried(), status: await machineStatus(machine.id) };
      await ensureMember(here.orgId, userId);
      // 1013 asks the computer to try again later; on 4401 its program gives up and its app throws the key away.
      expect({ out, back: await tried() }).toEqual({
        out: { link: CLOSE_NOT_CONFIGURED, hello: CLOSE_NOT_CONFIGURED, image: 401, chat: userId, status: "offline" },
        back: { hello: "welcome", image: 200, chat: userId },
      });
    }, 60_000);
  }

  test("a computer that was revoked is out for good, whoever is in the workspace: it is told not to try again", async () => {
    const { person } = await people("former-revoked");
    const machine = await computer(person.cookies);
    expect((await json(`/api/runners/${machine.id}`, { method: "DELETE", cookies: person.cookies })).status).toBe(200);
    expect(await stillOpen({ link: machine.link }, 8_000)).toEqual([]);
    expect([machine.closedWith(), (await linked(machine)).answer]).toEqual([CLOSE_TOKEN_REJECTED, CLOSE_TOKEN_REJECTED]);
  }, 60_000);

  test("a removal that is refused, and the last owner who cannot leave, close nothing", async () => {
    const all = await atWork("former-refused");
    const { owner, person, here, mates, theirs, others, machines } = all;
    const refused = [
      await json("/api/auth/organization/remove-member", { method: "POST", cookies: person.cookies, body: { memberIdOrEmail: owner.email, organizationId: here.orgId } }),
      await json("/api/auth/organization/remove-member", { method: "POST", cookies: owner.cookies, body: { memberIdOrEmail: `${uid("nobody")}@example.com`, organizationId: here.orgId } }),
      await json("/api/auth/organization/leave", { method: "POST", cookies: owner.cookies, body: { organizationId: here.orgId } }),
    ];
    expect(refused.map(({ status }) => status)).toEqual([403, 400, 400]);
    await reconcileFleetOnce();
    expect(await stillOpen(theirs, 300)).toEqual(Object.keys(theirs));
    expect(await stillOpen(others, 0)).toEqual(Object.keys(others));
    expect(await statusesOf({ theirs: here.id, mates })).toEqual({ theirs: "running", mates: "running" });
    expect(await machineStatus(machines.theirs.id)).toBe("online");
  }, 60_000);

  test("a preview request under way when the person is removed is cut, and nothing of it reaches the sandbox", async () => {
    const all = await people("former-preview");
    const { here, userId } = all;
    const waking = Promise.withResolvers<void>();
    let letIn = 0;
    const sent: string[] = [];
    const previews = new Hono<AppEnv>().route("/api/port-proxy", createPortProxyRoutes({
      threadBinding: async () => { letIn += 1; return { expectedSandbox: null }; },
      resolveEndpoint: async () => {
        await waking.promise;
        return { sandboxId: "box", baseUrl: "http://box.test", token: "", headers: {}, resolvedAt: Date.now() };
      },
      invalidateEndpoint: () => {},
      fetch: (async (url: string) => { sent.push(url); return new Response("the app"); }) as unknown as PortProxyDeps["fetch"],
    }, async (_c, next) => next()));
    const view = previewViewPrefix("/api/port-proxy", { orgId: here.orgId, userId, threadId: here.id, port: 3000, kind: "port" });
    const underWay = [
      // An upload that is still arriving, and a page that waits for its sandbox to wake up.
      previews.request(`${view}/upload`, { method: "POST", body: new ReadableStream({ start: (controller) => controller.enqueue(bytes("half")) }) }),
      previews.request(`${view}/page`),
    ];
    while (letIn < underWay.length) await Bun.sleep(5);
    expect((await ENDINGS.removed(all)).status).toBe(200);
    while (connections.connectedMemberships().some((held) => held.orgId === here.orgId && held.userId === userId)) await Bun.sleep(5);
    waking.resolve();
    for (const answer of await Promise.all(underWay)) {
      expect([answer.status, await answer.json()]).toEqual([403, { error: "not_a_member", message: "You are no longer a member of this workspace." }]);
    }
    expect(sent).toEqual([]);
  });

  test("an answer in the chat ends for the model too, though it has not said a word yet", async () => {
    const all = await people("former-chat");
    Object.assign(process.env, { OPENROUTER_API_KEY: "test-key", OPENROUTER_BASE_URL: `${box.url.origin}/model` });
    try {
      const stream = await reading(fetchApi("/api/chat", { method: "POST", cookies: all.person.cookies, body: { messages: [{ role: "user", content: "hello" }] } }));
      while (model === "not asked") await Bun.sleep(5);
      expect((await ENDINGS.removed(all)).status).toBe(200);
      expect(await stillOpen({ stream, "request to the model": () => model === "left" }, 8_000)).toEqual([]);
    } finally {
      delete process.env.OPENROUTER_API_KEY;
      delete process.env.OPENROUTER_BASE_URL;
    }
  }, 20_000);

  test("nobody waits for the clean-up: a turn whose stop is held up does not hold up the removal", async () => {
    const all = await people("former-slow");
    const held = Promise.withResolvers<void>();
    const locked = Promise.withResolvers<void>();
    const holding = db.transaction(async (tx) => {
      await tx.select({ id: runs.id }).from(runs).where(eq(runs.id, all.here.id)).for("update");
      locked.resolve();
      await held.promise;
    });
    await locked.promise;
    expect((await ENDINGS.removed(all)).status).toBe(200);
    expect(await statusesOf({ turn: all.here.id })).toEqual({ turn: "running" });
    held.resolve();
    await holding;
    expect(await afterStop({ turn: all.here.id })).toEqual({ turn: "failed" });
  });

  test("a membership that ended without its clean-up: the next pass closes and stops the same", async () => {
    const all = await atWork("former-unswept");
    const { here, mates, onMates, theirs, others, abroad, elsewhere } = all;
    await membershipGone(all);
    const live = spyOn(worker, "liveActorRunIds").mockReturnValue([here.id]);
    try {
      await reconcileFleetOnce();
    } finally {
      live.mockRestore();
    }
    expect({ open: await stillOpen(theirs, 8_000), stopped: await afterStop({ turn: here.id, onMates }) })
      .toEqual({ open: [], stopped: { turn: "failed", onMates: "failed" } });
    expect(await stillOpen(others, 0)).toEqual(Object.keys(others));
    expect(await stillOpen(abroad, 0)).toEqual(Object.keys(abroad));
    expect(await statusesOf({ mates, elsewhere: elsewhere.id })).toEqual({ mates: "running", elsewhere: "running" });
  }, 60_000);

  test("a turn at work of somebody who has nothing open: the next pass stops it too", async () => {
    const all = await people("former-unconnected");
    const mates = await runningTurn(all.here.orgId, await userIdOf(all.owner));
    await membershipGone(all);
    const live = spyOn(worker, "liveActorRunIds").mockReturnValue([all.here.id, all.elsewhere.id, mates]);
    try {
      await ending.sweepFormerMembers();
    } finally {
      live.mockRestore();
    }
    expect(await statusesOf({ turn: all.here.id, mates, elsewhere: all.elsewhere.id })).toEqual({ turn: "failed", mates: "running", elsewhere: "running" });
  });

  test("a turn that was queued when the process died is at work nowhere: the look at start-up ends it", async () => {
    const all = await people("former-start");
    const { here, elsewhere, owner, userId } = all;
    const queued = await runningTurn(here.orgId, userId, { status: "queued" });
    const mates = await runningTurn(here.orgId, await userIdOf(owner), { status: "queued" });
    await membershipGone(all);
    await ending.sweepFormerMembers();
    expect(await statusesOf({ queued })).toEqual({ queued: "queued" });
    await ending.sweepFormerMembers({ atStart: true });
    expect(await statusesOf({ turn: here.id, queued, mates, elsewhere: elsewhere.id }))
      .toEqual({ turn: "failed", queued: "failed", mates: "queued", elsewhere: "running" });
  }, 60_000);

  test("the pass asks the database nothing while nobody is connected and no turn is at work", async () => {
    const quiet = [spyOn(connections, "connectedMemberships").mockReturnValue([]), spyOn(worker, "liveActorRunIds").mockReturnValue([])];
    const asked = [spyOn(db, "select"), spyOn(db, "selectDistinct")];
    try {
      await ending.sweepFormerMembers();
      expect(asked.map((spy) => spy.mock.calls.length)).toEqual([0, 0]);
    } finally {
      for (const spy of [...quiet, ...asked]) spy.mockRestore();
    }
  });
});
