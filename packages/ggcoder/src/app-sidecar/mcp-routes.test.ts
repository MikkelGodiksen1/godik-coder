import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getServer } from "@kenkaiiii/gg-engine/internal/core/mcp/index.js";
import { useFakeHome } from "@kenkaiiii/gg-engine/internal/test-support/fake-home.js";
import { handleMcpRoutes } from "./mcp-routes.js";
import type { SessionRouteContext } from "./route-context.js";

const DAMAGED = '{"version":1,"servers":{"neon":{"tok';

describe("MCP routes with an unreadable sign-in file", () => {
  let home: string;
  let authFile: string;
  let restoreHome: () => void;
  let server: http.Server;
  let events: { type: string; data: unknown }[];
  const sync = vi.fn(async () => new Map());

  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), "gg-mcp-routes-"));
    restoreHome = useFakeHome(home);
    authFile = path.join(home, ".gg", "mcp-auth.json");
    await fs.mkdir(path.dirname(authFile), { recursive: true });
    await fs.writeFile(authFile, DAMAGED);
    events = [];
    sync.mockClear();
    const ctx = {
      // Not the home folder itself: there the project and global files are the same.
      cwd: path.join(home, "project"),
      host: "127.0.0.1",
      sessionId: "s",
      paths: {},
      session: { trustProject: async () => {} },
      trophies: { count: async () => {} },
      syncMcpServer: sync,
      broadcast: (type: string, data: unknown) => events.push({ type, data }),
    } as unknown as SessionRouteContext;
    server = http.createServer((req, res) => {
      if (!handleMcpRoutes(ctx, req, res, req.url ?? "", req.method ?? "")) res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  });
  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
    restoreHome();
    await fs.rm(home, { recursive: true, force: true });
  });

  async function post(route: string, body: unknown) {
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}${route}`, {
      method: "POST",
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }
  // Port 1 refuses at once, so no server is contacted.
  const add = (extra = "") =>
    post("/mcp/add", {
      line: `claude mcp add --transport http ${extra} trello http://127.0.0.1:1/mcp`,
      scope: "global",
    });

  it("reports an add whose sign-in client wasn't saved", async () => {
    const out = await add("--client-id cid");
    expect(out.status).toBe(500);
    expect(out.body.error).toMatch(/Added "trello", but its sign-in client wasn't saved.*damaged/);
    expect(await getServer("trello", path.join(home, "project"))).toBeTruthy();
    expect(sync).toHaveBeenCalledWith("trello");
    expect(await fs.readFile(authFile, "utf8")).toBe(DAMAGED);
  });

  it("warns when a removed server's sign-in wasn't deleted", async () => {
    expect((await add()).status).toBe(200);
    const out = await post("/mcp/remove", { name: "trello", scope: "global" });
    expect(out).toMatchObject({ status: 200, body: { removed: true } });
    expect(out.body.warning).toMatch(/wasn't deleted.*damaged/);
    expect(await fs.readFile(authFile, "utf8")).toBe(DAMAGED);
  });

  it("reports a failed login as an error, never as done", async () => {
    await add();
    expect((await post("/mcp/login", { name: "trello", scope: "global" })).status).toBe(202);
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0]).toMatchObject({
      type: "mcp_auth_error",
      data: { name: "trello", message: expect.stringMatching(/damaged/) },
    });
    expect(await fs.readFile(authFile, "utf8")).toBe(DAMAGED);
  });
});
