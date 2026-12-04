import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { McpCatalogCache } from "./catalog-cache.js";
import { MCPClientManager } from "./client.js";
import { McpAuthStoreError, McpOAuthStore, type McpOAuthEntry } from "./oauth-store.js";
import type { MCPServerConfig } from "./types.js";

const MCP_URL = "https://mcp.example.test/v1";
const ISSUER = "https://auth.example.test";

const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

/** A remote MCP server that accepts one browser sign-in. */
async function fakeRemote(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.pathname === "/.well-known/oauth-protected-resource/v1")
    return json({ resource: MCP_URL, authorization_servers: [ISSUER] });
  if (url.origin === ISSUER && url.pathname.startsWith("/.well-known/oauth-authorization-server"))
    return json({
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/authorize`,
      token_endpoint: `${ISSUER}/token`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
    });
  if (url.href === `${ISSUER}/token`)
    return json({ access_token: "good", refresh_token: "r", token_type: "Bearer" });
  if (url.href !== MCP_URL) return new Response("", { status: 404 });
  if (new Headers(init?.headers).get("authorization") !== "Bearer good")
    return json({ error: "invalid_token" }, 401, {
      "www-authenticate": `Bearer resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource/v1"`,
    });
  if ((init?.method ?? "GET") !== "POST") return new Response("", { status: 405 });
  const msg = JSON.parse(String(init?.body)) as { id?: number; method?: string };
  if (msg.id === undefined) return new Response("", { status: 202 });
  const result =
    msg.method === "initialize"
      ? {
          protocolVersion: "2025-11-25",
          capabilities: { tools: {} },
          serverInfo: { name: "fake", version: "1" },
        }
      : { tools: [{ name: "get_me", inputSchema: { type: "object", properties: {} } }] };
  return json({ jsonrpc: "2.0", id: msg.id, result }, 200, { "mcp-session-id": "s1" });
}

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

/** The browser coming back from the sign-in page; resolves with the page it shows. */
function finishInBrowser(authUrl: string, port: number): Promise<string> {
  const state = new URL(authUrl).searchParams.get("state") ?? "";
  const back = `http://127.0.0.1:${port}/oauth/callback?code=c&state=${state}&iss=${encodeURIComponent(ISSUER)}`;
  return new Promise((resolve, reject) => {
    http
      .get(back, (res) => {
        let page = "";
        res.on("data", (d) => (page += d));
        res.on("end", () => resolve(page));
      })
      .on("error", reject);
  });
}

/** Saves everything except what `refuse` matches. */
class RefusingStore extends McpOAuthStore {
  constructor(
    file: string,
    private readonly refuse: (patch: Partial<McpOAuthEntry>) => boolean,
  ) {
    super(file);
  }
  override async patch(name: string, patch: Partial<McpOAuthEntry>): Promise<void> {
    if (this.refuse(patch)) throw new McpAuthStoreError("The sign-in couldn't be saved (ENOSPC).");
    await super.patch(name, patch);
  }
}

describe("MCP login reports only saved sign-ins", () => {
  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "gg-mcp-login-"));
    file = path.join(dir, "mcp-auth.json");
    vi.stubGlobal("fetch", fakeRemote);
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    await fs.rm(dir, { recursive: true, force: true });
  });

  async function login(store: McpOAuthStore) {
    const port = await freePort();
    const config = {
      name: "trello",
      url: MCP_URL,
      oauth: { clientId: "cid", callbackPort: port },
    } as MCPServerConfig;
    const manager = new MCPClientManager({
      oauthStore: store,
      catalogCache: new McpCatalogCache(path.join(dir, "catalog.json")),
    });
    let page: Promise<string> | undefined;
    try {
      const result = await manager.login(
        config,
        (url) => (page = finishInBrowser(url, port)),
        10_000,
      );
      return { result, page: await page };
    } finally {
      await manager.dispose();
    }
  }

  it("succeeds when the tokens are on disk", async () => {
    const { result, page } = await login(new McpOAuthStore(file));
    expect(result).toEqual({ ok: true, toolCount: 1 });
    expect(await new McpOAuthStore(file).hasTokens("trello")).toBe(true);
    expect(page).not.toMatch(/success/i);
  });

  it("fails when the tokens can't be saved", async () => {
    const { result, page } = await login(new RefusingStore(file, (p) => p.tokens !== undefined));
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/couldn't be saved/) });
    expect(await new McpOAuthStore(file).hasTokens("trello")).toBe(false);
    expect(page).not.toMatch(/success/i);
  });

  it("stops before the browser opens when the file is damaged, and leaves it alone", async () => {
    await fs.writeFile(file, '{"version":1,"servers":{"neon":{"tok');
    const before = await fs.readFile(file, "utf8");
    const { result, page } = await login(new McpOAuthStore(file));
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/damaged/) });
    expect(page).toBeUndefined();
    expect(await fs.readFile(file, "utf8")).toBe(before);
  });

  it("still succeeds when only the cleanup after saved tokens fails", async () => {
    let saved = false;
    const store = new RefusingStore(file, (p) => {
      if (p.tokens) saved = true;
      return saved && "state" in p && p.state === undefined;
    });
    expect((await login(store)).result).toEqual({ ok: true, toolCount: 1 });
    expect(await new McpOAuthStore(file).hasTokens("trello")).toBe(true);
  });
});
