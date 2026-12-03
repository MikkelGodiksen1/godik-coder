import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { McpOAuthStore } from "./oauth-store.js";

const WRITER = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "__fixtures__",
  "oauth-store-writer.mjs",
);
const tokens = (access_token: string) => ({ access_token, token_type: "Bearer" });

let dir: string;
let file: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "gg-mcp-durable-"));
  file = path.join(dir, "mcp-auth.json");
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("McpOAuthStore never loses saved sign-ins", () => {
  it.each([
    ["half-written", '{"version":1,"servers":{"trello":{"tok'],
    ["empty", ""],
    ["not an object", "[]"],
    ["without servers", '{"version":1}'],
    ["with a broken servers list", '{"version":1,"servers":[]}'],
    ["with a broken server", '{"version":1,"servers":{"trello":null}}'],
  ])("refuses to overwrite a file that is %s", async (_name, content) => {
    await fs.writeFile(file, content);
    const store = new McpOAuthStore(file);
    await expect(store.patch("neon", { state: "s" })).rejects.toThrow(/damaged/);
    await expect(store.clear("trello")).rejects.toThrow(/damaged/);
    await expect(store.get("trello")).rejects.toThrow(/damaged/);
    await expect(store.hasTokens("trello")).rejects.toThrow(/damaged/);
    expect(await fs.readFile(file, "utf8")).toBe(content);
    expect(await fs.readdir(dir)).toEqual(["mcp-auth.json"]);
  });

  it("treats only a missing file as empty, and creates its folder", async () => {
    const nested = new McpOAuthStore(path.join(dir, "new", "mcp-auth.json"));
    expect(await nested.get("trello")).toEqual({});
    await nested.patch("trello", { tokens: tokens("T") });
    expect(await nested.hasTokens("trello")).toBe(true);
  });

  it("refuses to save when the file can't be read", async () => {
    // A folder in its place fails to read on every OS, even for an admin.
    await fs.mkdir(file);
    const store = new McpOAuthStore(file);
    await expect(store.patch("neon", { state: "s" })).rejects.toThrow(/couldn't be read/);
    await expect(store.get("neon")).rejects.toThrow(/couldn't be read/);
    expect((await fs.stat(file)).isDirectory()).toBe(true);
  });

  it("reports a failed save, keeps the old file and leaves nothing behind", async () => {
    const store = new McpOAuthStore(file);
    await store.patch("trello", { tokens: tokens("T") });
    const before = await fs.readFile(file, "utf8");
    vi.spyOn(fs, "rename").mockRejectedValue(Object.assign(new Error("full"), { code: "ENOSPC" }));
    await expect(store.patch("neon", { tokens: tokens("N") })).rejects.toThrow(/couldn't be saved/);
    expect(await fs.readFile(file, "utf8")).toBe(before);
    expect(await fs.readdir(dir)).toEqual(["mcp-auth.json"]);
  });

  it("keeps what another process saved while this one was preparing its own save", async () => {
    const store = new McpOAuthStore(file);
    await store.patch("trello", { tokens: tokens("T") });
    const rename = fs.rename;
    let raced = false;
    const open = fs.open;
    vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      if (!raced) {
        raced = true;
        const other = JSON.parse(await fs.readFile(file, "utf8")) as {
          servers: Record<string, unknown>;
        };
        other.servers.canva = { tokens: tokens("C") };
        await fs.writeFile(`${file}.other`, JSON.stringify(other));
        await rename(`${file}.other`, file);
      }
      return open(...args);
    });
    await store.patch("neon", { tokens: tokens("N") });
    expect(raced).toBe(true);
    for (const name of ["trello", "canva", "neon"]) expect(await store.hasTokens(name)).toBe(true);
  });

  it("keeps what another process saved while Windows made the replace wait", async () => {
    const store = new McpOAuthStore(file);
    await store.patch("trello", { tokens: tokens("T") });
    const rename = fs.rename;
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    let raced = false;
    vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (raced) return rename(from, to);
      raced = true;
      const other = JSON.parse(await fs.readFile(file, "utf8")) as {
        servers: Record<string, unknown>;
      };
      other.servers.canva = { tokens: tokens("C") };
      await fs.writeFile(`${file}.other`, JSON.stringify(other));
      await rename(`${file}.other`, file);
      throw Object.assign(new Error("busy"), { code: "EPERM" });
    });
    await store.patch("neon", { tokens: tokens("N") });
    expect(raced).toBe(true);
    for (const name of ["trello", "canva", "neon"]) expect(await store.hasTokens(name)).toBe(true);
  });

  it("recovers from a crashed save, and a logout also deletes the copy it left", async () => {
    const store = new McpOAuthStore(file);
    await store.patch("trello", { tokens: tokens("T") });
    const uuid = "00000000-0000-4000-8000-000000000000";
    const deadPid = 2147483644;
    const copy = await fs.readFile(file, "utf8");
    await fs.writeFile(`${file}.${deadPid}.${uuid}.tmp`, copy);
    await fs.writeFile(`${file}.lock`, JSON.stringify({ pid: deadPid, timestamp: Date.now() }));
    // Another process that is still saving, and a file that isn't ours.
    const kept = [`mcp-auth.json.${process.ppid}.${uuid}.tmp`, "mcp-auth.json.bak"];
    for (const name of kept) await fs.writeFile(path.join(dir, name), "x");
    await store.clear("trello");
    expect(await store.hasTokens("trello")).toBe(false);
    expect((await fs.readdir(dir)).sort()).toEqual(["mcp-auth.json", ...kept].sort());
  });

  it("keeps fields it doesn't know and stays private to the user", async () => {
    await fs.writeFile(file, '{"version":1,"later":true,"servers":{}}');
    await fs.chmod(file, 0o644);
    await new McpOAuthStore(file).patch("trello", { tokens: tokens("T") });
    expect(JSON.parse(await fs.readFile(file, "utf8"))).toMatchObject({ later: true });
    if (process.platform !== "win32") expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
  });

  it("keeps every server when one process saves many at once", async () => {
    const names = Array.from({ length: 60 }, (_, i) => `s${i}`);
    await Promise.all(
      names.map((name) => new McpOAuthStore(file).patch(name, { tokens: tokens(name) })),
    );
    const saved = JSON.parse(await fs.readFile(file, "utf8")) as { servers: object };
    expect(Object.keys(saved.servers).sort()).toEqual([...names].sort());
  });

  it("keeps every server when several processes save at once", async () => {
    const perWriter = 10;
    const writers = ["a", "b", "c", "d", "e"];
    await new McpOAuthStore(file).patch("before", { tokens: tokens("before") });
    const children = writers.map((writer) => {
      const child = spawn(
        process.execPath,
        ["--import", "tsx", WRITER, file, writer, String(perWriter)],
        { cwd: process.cwd(), stdio: ["pipe", "pipe", "pipe"] },
      );
      let stderr = "";
      child.stderr.on("data", (d) => (stderr += d));
      return {
        child,
        ready: new Promise<void>((resolve) => child.stdout.once("data", () => resolve())),
        done: new Promise<string>((resolve) =>
          child.once("close", (code) => resolve(code === 0 ? "ok" : `exit ${code}: ${stderr}`)),
        ),
      };
    });
    await Promise.all(children.map((c) => Promise.race([c.ready, c.done])));
    for (const c of children) c.child.stdin.end("go\n");
    expect(await Promise.all(children.map((c) => c.done))).toEqual(writers.map(() => "ok"));

    const saved = JSON.parse(await fs.readFile(file, "utf8")) as { servers: object };
    const expected = writers.flatMap((w) =>
      Array.from({ length: perWriter }, (_, i) => `${w}-${i}`),
    );
    expect(Object.keys(saved.servers).sort()).toEqual([...expected, "before"].sort());
    expect(await fs.readdir(dir)).toEqual(["mcp-auth.json"]);
  }, 60_000);
});
