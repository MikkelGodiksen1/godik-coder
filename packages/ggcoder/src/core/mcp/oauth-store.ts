import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { getAppPaths, withFileLock } from "@kenkaiiii/gg-core";
import type { OAuthClientInformationFull, OAuthTokens } from "@modelcontextprotocol/client";
import { log } from "../logger.js";
import { processIsAlive } from "../session-manager.js";
import { retryWindowsReplace } from "../session-storage.js";
import { emitMcpTokensChanged } from "./oauth-events.js";
import { noteMcpTokensSaved } from "./oauth-refresh.js";

/**
 * Persisted OAuth state for ONE remote MCP server (RFC 8414/7591/6749 flow).
 *
 * - `clientInformation` is the dynamic client registration (RFC 7591) result —
 *   reused across logins so the registered `redirect_uri` stays valid.
 * - `tokens` is the access/refresh pair; the MCP SDK refreshes it in place and
 *   calls `saveTokens` so a logged-in server reconnects silently at startup.
 * - `codeVerifier` is the in-flight PKCE verifier, only meaningful between the
 *   authorize redirect and the token exchange (`finishAuth`).
 * - `state` is the in-flight CSRF `state` value the loopback callback validates.
 */
export interface McpOAuthEntry {
  clientInformation?: OAuthClientInformationFull;
  tokens?: OAuthTokens;
  codeVerifier?: string;
  state?: string;
}

interface McpAuthFile {
  servers: Record<string, McpOAuthEntry>;
  [key: string]: unknown;
}

/** The sign-in file couldn't be read or saved. The message is safe to show. */
export class McpAuthStoreError extends Error {
  override readonly name = "McpAuthStoreError";

  constructor(
    message: string,
    /** The file exists but can't be used, so whether a sign-in is saved is unknown. */
    readonly unreadable = false,
  ) {
    super(message);
  }
}

const DAMAGED =
  "The MCP sign-in file (mcp-auth.json) is damaged, so it was left unchanged. Repair or move it, then try again.";
/** Saves that lose a race to another process start over, but not forever. */
const MAX_SAVE_ATTEMPTS = 10;
/** Saves wait for each other here first, so one process never queues on its own file lock. */
const saveQueues = new Map<string, Promise<unknown>>();

function inSaveQueue(key: string, save: () => Promise<void>): Promise<void> {
  const run = (saveQueues.get(key) ?? Promise.resolve()).then(save);
  const settled = run.catch(() => {});
  saveQueues.set(key, settled);
  void settled.then(() => {
    if (saveQueues.get(key) === settled) saveQueues.delete(key);
  });
  return run;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function errorCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | undefined)?.code;
}

function parseAuthFile(raw: string | undefined): McpAuthFile {
  if (raw === undefined) return { version: 1, servers: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new McpAuthStoreError(DAMAGED, true);
  }
  if (
    !isObject(parsed) ||
    !isObject(parsed.servers) ||
    !Object.values(parsed.servers).every(isObject)
  ) {
    throw new McpAuthStoreError(DAMAGED, true);
  }
  return parsed as McpAuthFile;
}

/** A save that crashed left a copy of every sign-in, which a logout must not miss. */
async function removeCrashedSaves(file: string): Promise<void> {
  const prefix = `${path.basename(file)}.`;
  for (const name of await fs.readdir(path.dirname(file)).catch(() => [])) {
    if (!name.startsWith(prefix)) continue;
    const pid = /^(\d+)\.[0-9a-f-]{36}\.tmp$/.exec(name.slice(prefix.length))?.[1];
    if (pid === undefined || processIsAlive(Number(pid))) continue;
    await fs.unlink(path.join(path.dirname(file), name)).catch(() => {});
  }
}

/**
 * File-backed store for remote-MCP OAuth credentials, living next to the CLI's
 * other auth at `~/.gg/mcp-auth.json`. Keyed by server name (the same identity
 * the config + UI use). Every read re-reads the file so concurrent sidecars /
 * windows see each other's logins. Only a missing file counts as empty: an
 * unreadable one throws and is never replaced, because it may hold every login.
 */
export class McpOAuthStore {
  constructor(private readonly filePath: string = getAppPaths().mcpAuthFile) {}

  /** The backing file (watched for cross-process logins). */
  get path(): string {
    return this.filePath;
  }

  /** The file's text, or undefined when there is no file. */
  private async readRaw(file: string): Promise<string | undefined> {
    let raw: string | undefined;
    try {
      // Windows refuses a read for a moment while another process replaces the file.
      await retryWindowsReplace(async () => {
        raw = await fs.readFile(file, "utf-8");
      });
      return raw;
    } catch (err) {
      if (errorCode(err) === "ENOENT") return undefined;
      throw new McpAuthStoreError(
        `The MCP sign-in file (mcp-auth.json) couldn't be read (${errorCode(err) ?? "unknown error"}). Nothing was changed.`,
        true,
      );
    }
  }

  private async readAll(): Promise<McpAuthFile> {
    return parseAuthFile(await this.readRaw(this.filePath));
  }

  /** Put `content` in place whole, unless the file is no longer what we read. */
  private async replace(file: string, read: string | undefined, content: string): Promise<boolean> {
    const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    try {
      const handle = await fs.open(temp, "wx", 0o600);
      try {
        await handle.writeFile(content, "utf-8");
        await handle.sync().catch(() => {});
      } finally {
        await handle.close();
      }
      let unchanged = false;
      await retryWindowsReplace(async () => {
        // A holder stalled past the lock's limit loses it; then this save must start over.
        unchanged = (await this.readRaw(file)) === read;
        if (unchanged) await fs.rename(temp, file);
      });
      return unchanged;
    } finally {
      await fs.unlink(temp).catch(() => {});
    }
  }

  /** Read, change and write under a lock shared by every process. Throws when not saved. */
  private update(change: (servers: McpAuthFile["servers"]) => boolean): Promise<void> {
    return inSaveQueue(this.filePath, async () => {
      try {
        await fs.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
        // A symlinked file stays a symlink.
        const file = await fs.realpath(this.filePath).catch(() => this.filePath);
        await withFileLock(file, async () => {
          await removeCrashedSaves(file);
          for (let attempt = 0; attempt < MAX_SAVE_ATTEMPTS; attempt++) {
            const raw = await this.readRaw(file);
            const data = parseAuthFile(raw);
            if (!change(data.servers)) return;
            if (await this.replace(file, raw, JSON.stringify(data, null, 2))) return;
          }
          throw new McpAuthStoreError(
            "The MCP sign-in file (mcp-auth.json) couldn't be saved because other windows kept changing it. Try again.",
          );
        });
      } catch (err) {
        const failure =
          err instanceof McpAuthStoreError
            ? err
            : new McpAuthStoreError(
                `The MCP sign-in file (mcp-auth.json) couldn't be saved (${errorCode(err) ?? "unknown error"}).`,
              );
        log("WARN", "mcp", "failed to persist MCP OAuth store", { message: failure.message });
        throw failure;
      }
    });
  }

  async get(name: string): Promise<McpOAuthEntry> {
    const all = await this.readAll();
    return all.servers[name] ?? {};
  }

  /** Merge a partial entry into the server's record. Throws when it wasn't saved. */
  async patch(name: string, patch: Partial<McpOAuthEntry>): Promise<void> {
    await this.update((servers) => {
      servers[name] = { ...(servers[name] ?? {}), ...patch };
      return true;
    });
    // Tokens written (login, refresh): unblock a waiting refresh and tell live
    // sessions, so one that cached "Requires login." reconnects.
    if (patch.tokens?.access_token) {
      noteMcpTokensSaved(name);
      emitMcpTokensChanged(name);
    }
  }

  /**
   * Remember a pre-registered client (`--client-id`, optional secret) so
   * sign-in uses it instead of registering one. Old tokens belonged to a
   * different client, so they go.
   */
  async setClient(name: string, clientId: string, clientSecret?: string): Promise<void> {
    await this.patch(name, {
      clientInformation: {
        client_id: clientId,
        ...(clientSecret ? { client_secret: clientSecret } : {}),
      } as OAuthClientInformationFull,
      tokens: undefined,
    });
  }

  /** Drop a server's whole OAuth record (used on logout / removal). */
  async clear(name: string): Promise<void> {
    await this.update((servers) => {
      if (!servers[name]) return false;
      delete servers[name];
      return true;
    });
  }

  /** Whether this server has saved tokens (i.e. has completed login at least once). */
  async hasTokens(name: string): Promise<boolean> {
    const entry = await this.get(name);
    return !!entry.tokens?.access_token;
  }
}
