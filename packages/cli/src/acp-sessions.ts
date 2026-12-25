// Durable ACP-session to UseAgent-thread aliases. This file is deliberately best-effort:
// state IO failures must never prevent dispatching or continuing a cloud run.

import { randomUUID } from "node:crypto";
import { chmod, mkdir, open, readFile, readdir, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const MAX_SESSIONS = 500;
const SESSION_FILE = /^([A-Za-z0-9_-]+)\.json$/;

type StoredSession = {
  readonly version: 1;
  readonly sessionId: string;
  readonly threadId: string;
};

function validSessionId(value: string): boolean {
  return /^[A-Za-z0-9_-]+$/.test(value);
}

function validStoredSession(value: unknown, sessionId: string): value is StoredSession {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return row.version === 1 && row.sessionId === sessionId && typeof row.threadId === "string";
}

export function acpSessionStateDir(env: Record<string, string | undefined>): string {
  const stateHome =
    env.USEAGENT_ACP_STATE_DIR?.trim() ||
    env.XDG_STATE_HOME?.trim() ||
    join(env.HOME?.trim() || homedir(), ".local", "state");
  // Always a directory of our own: AcpSessionMap makes it private and deletes its oldest records.
  return join(stateHome, "useagent", "acp-sessions");
}

export class AcpSessionMap {
  readonly #directory: string;

  constructor(directory: string) {
    this.#directory = directory;
  }

  async get(sessionId: string): Promise<string | undefined> {
    if (!validSessionId(sessionId)) return undefined;
    try {
      const parsed: unknown = JSON.parse(await readFile(this.#recordPath(sessionId), "utf8"));
      return validStoredSession(parsed, sessionId) ? parsed.threadId : undefined;
    } catch {
      // Missing, corrupt, and unreadable records are absent aliases.
      return undefined;
    }
  }

  async remember(sessionId: string, threadId: string): Promise<void> {
    if (!validSessionId(sessionId)) return;
    const temporary = join(this.#directory, `.${sessionId}.${process.pid}.${randomUUID()}.tmp`);
    let handle: Awaited<ReturnType<typeof open>> | null = null;
    try {
      await mkdir(this.#directory, { recursive: true, mode: 0o700 });
      await chmod(this.#directory, 0o700);
      handle = await open(temporary, "wx", 0o600);
      const record: StoredSession = { version: 1, sessionId, threadId };
      await handle.writeFile(`${JSON.stringify(record)}\n`, "utf8");
      await handle.sync();
      await handle.close();
      handle = null;
      const destination = this.#recordPath(sessionId);
      await rename(temporary, destination);
      await chmod(destination, 0o600);
    } catch {
      try {
        await handle?.close();
      } catch {}
      await rm(temporary, { force: true }).catch(() => {});
      return;
    }
    await this.#prune().catch(() => {});
  }

  #recordPath(sessionId: string): string {
    return join(this.#directory, `${sessionId}.json`);
  }

  async #prune(): Promise<void> {
    const entries = await readdir(this.#directory, { withFileTypes: true });
    const records = await Promise.all(entries
      .filter((entry) => entry.isFile() && SESSION_FILE.test(entry.name))
      .map(async (entry) => {
        const path = join(this.#directory, entry.name);
        try {
          return { path, name: entry.name, mtimeMs: (await stat(path)).mtimeMs };
        } catch {
          return null;
        }
      }));
    const oldest = records
      .filter((record): record is NonNullable<typeof record> => record !== null)
      .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name))
      .slice(MAX_SESSIONS);
    await Promise.all(oldest.map(({ path }) => rm(path, { force: true }).catch(() => {})));
  }
}
