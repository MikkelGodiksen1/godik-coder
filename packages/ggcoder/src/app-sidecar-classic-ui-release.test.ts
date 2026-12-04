import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { keepOnRelease } from "./app-sidecar/fix-all-checkout.js";

/**
 * GODIK CODER runs its classic UI on Ken's engine. That UI can't show a session
 * working with no window, so switching project or closing a window must close
 * the session, never leave it running in the background (GODIK.md, "Frozen UI").
 */
const DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(DIR, "../../..");
const read = (rel: string): string => fs.readFileSync(path.join(REPO, rel), "utf8");

function body(source: string, head: string): string {
  const start = source.indexOf(head);
  expect(start, `${head} not found`).toBeGreaterThan(-1);
  let depth = 0;
  for (let i = source.indexOf("{", start); i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}" && --depth === 0) return source.slice(start, i + 1);
  }
  throw new Error(`unbalanced ${head}`);
}

function sourcesUnder(rel: string, ext: RegExp): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (ext.test(entry.name) && !/\.test\.[a-z]+$/.test(entry.name))
        out.push(fs.readFileSync(full, "utf8"));
    }
  };
  walk(path.join(REPO, rel));
  return out;
}

describe("classic UI: no session keeps working without a window", () => {
  it("closes a session released without ?detach=1 when no Fix all run owns it", () => {
    expect(keepOnRelease("", null)).toBe(false);
    expect(keepOnRelease("", undefined)).toBe(false);
    expect(keepOnRelease("", { owns: () => false } as never)).toBe(false);
    expect(keepOnRelease("detach=1", null)).toBe(true);
  });

  it("only keeps a released session through keepOnRelease", () => {
    const sidecar = read("packages/ggcoder/src/app-sidecar.ts");
    const start = sidecar.indexOf('method === "DELETE" && url.startsWith("/session/")');
    expect(start).toBeGreaterThan(-1);
    const route = sidecar.slice(start, sidecar.indexOf("return;\n    }", start));
    expect(route).toContain("keepOnRelease(query, sessions.get(id)?.fixAll?.())");
  });

  it("switching project and closing a window delete the session, never detach it", () => {
    const windows = read("gg-app/src-tauri/src/windows.rs");
    const select = body(windows, "pub(crate) async fn select_project(");
    expect(select).toContain("daemon_delete_session(");
    expect(select).not.toContain("daemon_release_session(");
    const rust = sourcesUnder("gg-app/src-tauri/src", /\.rs$/).join("\n");
    // The only release call that may detach is the delete helper's own (false).
    const detaching = [...rust.matchAll(/daemon_release_session\([^;]*?\btrue\)/g)];
    expect(detaching.map((m) => m[0])).toEqual([]);
  });

  it("the classic UI starts nothing that outlives its window", () => {
    const ui = sourcesUnder("gg-app/src", /\.tsx?$/).join("\n");
    for (const cmd of ["agent_fix_all_start", "open_session_window", "agent_background_sessions"])
      expect(ui, cmd).not.toContain(`"${cmd}"`);
  });
});
