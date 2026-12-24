import { awaitWithSignal } from "../util/abortable-operation";

// What each member holds open in a workspace: a stream, a socket, a preview
// still answering, the link of their own computer. Each was let in when it
// opened and is asked nothing after that, so it closes from here when the
// membership ends (membership-ended.ts). Process-local, like the connections
// themselves (one backend per database).

export interface Membership { readonly orgId: string; readonly userId: string }

const held = new Map<string, Set<() => void>>();

/** One name for one person in one workspace. */
export const membershipKey = ({ orgId, userId }: Membership): string => JSON.stringify([orgId, userId]);

/** Hold a connection of a member's: `close` ends it when their membership does. The answer lets go of one that
 *  ended by itself, and is safe to call twice. A connection of nobody's has no membership to lose. */
export function holdConnection(orgId: string, userId: string | null, close: () => void): () => void {
  if (!userId) return () => {};
  const key = membershipKey({ orgId, userId });
  const set = held.get(key) ?? new Set();
  held.set(key, set.add(close));
  return () => {
    set.delete(close);
    if (set.size === 0 && held.get(key) === set) held.delete(key);
  };
}

/** The memberships that hold something open now. */
export function connectedMemberships(): Membership[] {
  return [...held.keys()].map((key) => {
    const [orgId, userId] = JSON.parse(key) as [string, string];
    return { orgId, userId };
  });
}

/** Close everything the person holds open in this workspace; what they hold in another stays. */
export function closeConnections(membership: Membership): void {
  const key = membershipKey(membership);
  const closing = held.get(key) ?? [];
  held.delete(key);
  for (const close of closing) {
    try {
      close();
    } catch {
      // It ended by itself in the meantime.
    }
  }
}

/** `body`, calling `release` when it ends, fails or is cancelled. */
function releasedAtEnd(body: ReadableStream<Uint8Array>, release: () => void): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { value, done } = await reader.read();
        if (!done) return controller.enqueue(value);
        release();
        controller.close();
      } catch (error) {
        release();
        controller.error(error);
      }
    },
    cancel(reason) {
      release();
      return reader.cancel(reason);
    },
  });
}

/** One request a member has passed on to a sandbox, held from its arrival to the last byte of its answer: a slow
 *  upload, a long poll still waiting and a page still streaming all end with the membership. */
export function holdRequest(orgId: string, userId: string | null, request: Request) {
  const ended = new AbortController();
  const release = holdConnection(orgId, userId, () => ended.abort());
  const signal = AbortSignal.any([request.signal, ended.signal]);
  let answering = false;
  return {
    /** Aborts when the client leaves or the membership ends. */
    signal,
    membershipEnded: (): boolean => ended.signal.aborted,
    /** What the client sent, given up on when the signal aborts. */
    body: (): Promise<ArrayBuffer | undefined> =>
      request.method === "GET" || request.method === "HEAD" ? Promise.resolve(undefined) : awaitWithSignal(() => request.arrayBuffer(), signal),
    /** The sandbox's answer, held until its last byte. */
    answer(upstream: Response): Response {
      if (!upstream.body) return upstream;
      answering = true;
      return new Response(releasedAtEnd(upstream.body, release), { status: upstream.status, headers: upstream.headers });
    },
    /** The request is over, unless its answer is still on its way. */
    done(): void {
      if (!answering) release();
    },
  };
}

export type HeldRequest = ReturnType<typeof holdRequest>;
