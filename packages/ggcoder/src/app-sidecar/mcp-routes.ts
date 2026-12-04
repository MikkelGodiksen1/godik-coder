import { emitMcpTokensChanged } from "@kenkaiiii/gg-engine/internal/core/mcp/oauth-events.js";
import type http from "node:http";
import { log } from "@kenkaiiii/gg-core";
import {
  removeServer,
  getServer,
  parseMcpAddCommand,
  saveMcpServer,
  MCPClientManager,
  McpOAuthStore,
  type MCPScope,
} from "@kenkaiiii/gg-engine/internal/core/mcp/index.js";
import { readBody, json } from "./http.js";
import { buildMcpRows, probeMcp } from "./mcp-rows.js";
import type { SessionRouteContext } from "./route-context.js";

export function handleMcpRoutes(
  ctx: SessionRouteContext,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: string,
  method: string,
): boolean {
  // ── MCP server management (mirrors `ggcoder mcp`) ──────────────────
  // `targetCwd` (project scope) overrides the window cwd so a server can be
  // added/removed for ANY discovered project, not just this window's. Global
  // scope ignores it (always ~/.gg/mcp.json).
  if (method === "GET" && (url === "/mcp" || url.startsWith("/mcp?"))) {
    const targetCwd = new URL(url, `http://${ctx.host}`).searchParams.get("cwd") ?? ctx.cwd;
    void buildMcpRows(targetCwd, ctx.paths.settingsFile)
      .then((servers) => json(res, 200, { servers }))
      .catch((err) => {
        log("ERROR", "app-sidecar", "buildMcpRows failed", {
          message: err instanceof Error ? err.message : String(err),
        });
        json(res, 200, { servers: [] });
      });
    return true;
  }

  if (method === "POST" && url === "/mcp/add") {
    void readBody(req, res).then(async (raw) => {
      if (raw === null) return;
      let line: string;
      let scopeValue: string;
      let bodyCwd: string | undefined;
      try {
        const body = JSON.parse(raw) as {
          line?: string;
          scope?: string;
          cwd?: string;
        };
        line = body.line ?? "";
        scopeValue = body.scope ?? "global";
        bodyCwd = body.cwd;
      } catch {
        json(res, 400, { error: "invalid JSON body" });
        return;
      }
      const scope: MCPScope = scopeValue === "project" ? "project" : "global";
      if (scope === "project" && !bodyCwd) {
        json(res, 400, { error: "project scope requires a project (cwd)." });
        return;
      }
      const targetCwd = bodyCwd ?? ctx.cwd;
      const parsed = parseMcpAddCommand(line);
      if (!parsed.ok) {
        json(res, 400, { error: parsed.error });
        return;
      }
      const config = parsed.value.config;
      try {
        // Best-effort probe — never blocks the save. A failed connect is
        // surfaced to the UI but the config is still persisted (mirrors the
        // CLI). probeMcp swallows connect errors; the try/catch guards the
        // persist step so a write failure returns a 500 instead of becoming
        // an unhandled rejection that would crash the sidecar.
        // Adding a project-scope server is an explicit trust signal — the
        // user chose to put a server in this repo's .gg/mcp.json, so
        // saveMcpServer auto-trusts the project.
        const saved = await saveMcpServer(config, scope, targetCwd, true, {
          probe: probeMcp,
          trustProject: (dir) => ctx.session.trustProject(dir),
          onAdded: () => void ctx.trophies.count("mcpServersAdded", ctx.sessionId),
        });
        if (!saved.ok) {
          json(res, 400, { error: saved.error });
          return;
        }
        let clientError: string | undefined;
        if (config.oauth?.clientId) {
          try {
            await new McpOAuthStore().setClient(
              config.name,
              config.oauth.clientId,
              parsed.value.clientSecret,
            );
          } catch (err) {
            clientError = err instanceof Error ? err.message : String(err);
          }
        }
        // Open windows load it now; the reply doesn't wait on a second connect.
        void ctx.syncMcpServer(config.name);
        if (clientError) {
          json(res, 500, {
            error: `Added "${config.name}", but its sign-in client wasn't saved. ${clientError}`,
          });
          return;
        }
        json(res, 200, saved);
      } catch (err) {
        json(res, 500, {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });
    return true;
  }

  if (method === "POST" && url === "/mcp/remove") {
    void readBody(req, res).then(async (raw) => {
      if (raw === null) return;
      let name: string;
      let scopeValue: string;
      let bodyCwd: string | undefined;
      try {
        const body = JSON.parse(raw) as {
          name?: string;
          scope?: string;
          cwd?: string;
        };
        name = body.name ?? "";
        scopeValue = body.scope ?? "global";
        bodyCwd = body.cwd;
      } catch {
        json(res, 400, { error: "invalid JSON body" });
        return;
      }
      if (!name.trim()) {
        json(res, 400, { error: "missing server name" });
        return;
      }
      const scope: MCPScope = scopeValue === "project" ? "project" : "global";
      if (scope === "project" && !bodyCwd) {
        json(res, 400, { error: "project scope requires a project (cwd)." });
        return;
      }
      const targetCwd = bodyCwd ?? ctx.cwd;
      const removed = await removeServer(name, scope, targetCwd);
      // Drop any saved OAuth tokens for this server so a re-add starts clean.
      let warning: string | undefined;
      try {
        await new McpOAuthStore().clear(name);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        warning = `The saved sign-in for "${name}" wasn't deleted. ${reason}`;
      }
      if (removed) await ctx.syncMcpServer(name);
      json(res, 200, { removed, ...(warning ? { warning } : {}) });
    });
    return true;
  }

  // Interactive OAuth login for a remote (HTTP) MCP server. The browser is
  // opened by the webview in response to the broadcast `mcp_auth_url` event;
  // progress + outcome stream via `mcp_auth_done` /
  // `mcp_auth_error`. Responds 202 immediately and runs the flow in the
  // background (the browser round-trip can take a while).
  if (method === "POST" && url === "/mcp/login") {
    void readBody(req, res).then(async (raw) => {
      if (raw === null) return;
      let name: string;
      let scopeValue: string;
      let bodyCwd: string | undefined;
      try {
        const body = JSON.parse(raw) as { name?: string; scope?: string; cwd?: string };
        name = body.name ?? "";
        scopeValue = body.scope ?? "global";
        bodyCwd = body.cwd;
      } catch {
        json(res, 400, { error: "invalid JSON body" });
        return;
      }
      if (!name.trim()) {
        json(res, 400, { error: "missing server name" });
        return;
      }
      const scope: MCPScope = scopeValue === "project" ? "project" : "global";
      const targetCwd = bodyCwd ?? ctx.cwd;
      const scoped = await getServer(name, targetCwd);
      if (!scoped || scoped.scope !== scope) {
        json(res, 404, { error: `No "${name}" server found.` });
        return;
      }
      if (!scoped.config.url) {
        json(res, 400, { error: "Login is only supported for HTTP MCP servers." });
        return;
      }
      json(res, 202, { accepted: true });
      const manager = new MCPClientManager();
      try {
        const result = await manager.login(scoped.config, (authUrl) => {
          ctx.broadcast("mcp_auth_url", { name, url: authUrl });
        });
        if (result.ok) {
          // Live sessions holding a cached "Requires login." for this server
          // reconnect now (the store also announces the saved tokens; this
          // covers a login whose tokens were already on disk).
          emitMcpTokensChanged(name);
          ctx.broadcast("mcp_auth_done", { name, toolCount: result.toolCount });
          // Signed in: sessions that couldn't connect before retry now.
          void ctx.syncMcpServer(name);
        } else {
          ctx.broadcast("mcp_auth_error", { name, message: result.error ?? "Login failed." });
        }
      } catch (err) {
        ctx.broadcast("mcp_auth_error", {
          name,
          message: err instanceof Error ? err.message : String(err),
        });
      } finally {
        await manager.dispose().catch(() => {});
      }
    });
    return true;
  }

  return false;
}
