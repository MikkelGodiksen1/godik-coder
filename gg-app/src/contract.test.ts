// GODIK CODER keeps its own UI on Ken's engine (GODIK.md, "Frozen UI"). This
// gate fails when an upstream merge breaks the contract between them: a Tauri
// command the UI calls, a sidecar route the Rust proxy calls, or an event the
// sidecar sends that the UI never handles.
import { describe, expect, it } from "vitest";

type Sources = Record<string, string>;
const UI: Sources = import.meta.glob<string>(
  ["./**/*.{ts,tsx}", "!./**/*.test.{ts,tsx}", "!./**/*.d.ts"],
  { query: "?raw", import: "default", eager: true },
);
const RUST: Sources = import.meta.glob<string>("../src-tauri/src/**/*.rs", {
  query: "?raw",
  import: "default",
  eager: true,
});
const SIDECAR: Sources = import.meta.glob<string>(
  [
    "../../packages/ggcoder/src/**/*.ts",
    "../../packages/gg-engine/src/**/*.ts",
    "!../../packages/*/src/**/*.test.ts",
    "!../../packages/*/src/**/*.d.ts",
  ],
  { query: "?raw", import: "default", eager: true },
);
const files = (sources: Sources) => Object.entries(sources).map(([file, text]) => ({ file, text }));
const uiFiles = files(UI);
const rustFiles = files(RUST);
const sidecarText = Object.values(SIDECAR).join("\n");
const libRs = RUST["../src-tauri/src/lib.rs"] ?? "";

/** Pure: every Tauri command a source file invokes by literal name. */
function invokedCommands(source: string): string[] {
  return [...source.matchAll(/\binvoke(?:<[^>(]*(?:<[^>]*>[^>(]*)*>)?\(\s*"([\w:|-]+)"/g)].map(
    (m) => m[1]!,
  );
}

/** Pure: the command names in lib.rs's `generate_handler![…]`, by their last segment. */
function registeredCommands(libRs: string): Set<string> {
  const block = /generate_handler!\[([\s\S]*?)\]/.exec(libRs)?.[1] ?? "";
  return new Set(
    block
      .split(",")
      .map((s) => s.trim().split("::").pop()!)
      .filter(Boolean),
  );
}

/** Pure: sidecar paths a Rust source builds on `sidecar_base` or a sidecar helper. */
function proxiedPaths(rust: string): string[] {
  const paths = [
    ...[...rust.matchAll(/"\{(?:base)?\}(\/[^"\s]*)"/g)].map((m) => m[1]!),
    ...[...rust.matchAll(/sidecar_\w+\(\s*&?webview,\s*&?client,\s*"(\/[^"]*)"/g)].map(
      (m) => m[1]!,
    ),
  ];
  // "/jiwa/{}" is a prefix route; "/files?q={}" is "/files".
  return paths.map((p) => p.split("?")[0]!.replace(/\{\}.*$/, ""));
}

/** Pure: event types the sidecar broadcasts by literal name. */
function broadcastEvents(source: string): string[] {
  return [...source.matchAll(/\b[bB]roadcast(?:All|Error)?\(\s*"([a-z_]+)"/g)].map((m) => m[1]!);
}

/** Pure: event types a UI source reads (`case "x":`, `type === "x"` or `type !== "x"`). */
function handledEvents(source: string): Set<string> {
  return new Set(
    [...source.matchAll(/case "([a-z_]+)":|\.type [!=]== "([a-z_]+)"/g)].map((m) => m[1] ?? m[2]!),
  );
}

// Engine events the classic UI deliberately doesn't show: each only matters to
// a UI feature it doesn't have. Remove an entry when the UI starts handling it.
const IGNORED_EVENTS: Record<string, string> = {
  background_sessions: "runs kept alive after a project switch are only in Ken's new UI",
  feature_map: "the Feature map is only in Ken's new UI",
  fix_all: "Fix all is only in Ken's new UI",
  fix_all_step: "Fix all is only in Ken's new UI",
  pr_card: "Git ship / PR cards are only in Ken's new UI",
  serve_change: "the classic UI reads Remote's state on demand (getServeStatus)",
};

/** Pure: whether the sidecar source handles `route`: as a literal, a query or
 *  prefix route, or under a route-family constant (`const BASE = "/feature-map/fix-all"`). */
function sidecarHandles(source: string, route: string): boolean {
  if ([`"${route}"`, `"${route}?"`, `"${route}/"`].some((lit) => source.includes(lit))) return true;
  const families = [...source.matchAll(/const [A-Z_]+ = "(\/[\w/-]+)";/g)].map((m) => m[1]!);
  return families.some((base) => route.startsWith(`${base}/`));
}

describe("UI ↔ engine contract", () => {
  it("parses the shapes it relies on", () => {
    expect(invokedCommands('invoke<{ a: Array<string> }>("agent_state"); invoke("x_y")')).toEqual([
      "agent_state",
      "x_y",
    ]);
    expect([...registeredCommands("generate_handler![a::b, c::d::e,\n f\n])")]).toEqual([
      "b",
      "e",
      "f",
    ]);
    expect(
      proxiedPaths(
        'format!("{}/ask/{}", sidecar_base(port), id); format!("{base}/files?q={}", q); sidecar_get_json(&webview, &client, "/export?name=1")',
      ),
    ).toEqual(["/ask/", "/files", "/export"]);
    expect(broadcastEvents('ctx.broadcast("run_end", {}); broadcastError("error", e)')).toEqual([
      "run_end",
      "error",
    ]);
    expect([...handledEvents('case "run_end": if (e.type === "ready") e.type !== "x"')]).toEqual([
      "run_end",
      "ready",
      "x",
    ]);
    expect(sidecarHandles('url.startsWith("/pr-status?")', "/pr-status")).toBe(true);
    expect(
      sidecarHandles('const BASE = "/feature-map/fix-all";', "/feature-map/fix-all/start"),
    ).toBe(true);
    expect(sidecarHandles('url === "/polls"', "/poll")).toBe(false);
  });

  it("registers every Tauri command the UI invokes", () => {
    const registered = registeredCommands(libRs);
    expect(registered.size, "sanity: lib.rs registers commands").toBeGreaterThan(50);
    const missing = uiFiles.flatMap(({ file, text }) =>
      invokedCommands(text)
        .filter((cmd) => !cmd.startsWith("plugin:") && !registered.has(cmd))
        .map((cmd) => `${file}: ${cmd}`),
    );
    expect(missing, "register the command in lib.rs, or stop calling it").toEqual([]);
  });

  it("only proxies to sidecar routes the engine still handles", () => {
    const all = rustFiles.flatMap(({ file, text }) => proxiedPaths(text).map((p) => ({ file, p })));
    expect(all.length, "sanity: the proxy scan found routes").toBeGreaterThan(50);
    const missing = all
      .filter(({ p }) => !sidecarHandles(sidecarText, p))
      .map(({ file, p }) => `${file}: ${p}`);
    expect(missing, "the engine dropped or renamed these routes").toEqual([]);
  });

  it("handles every event the sidecar broadcasts, or ignores it on purpose", () => {
    const handled = new Set(uiFiles.flatMap(({ text }) => [...handledEvents(text)]));
    const sent = new Set(broadcastEvents(sidecarText));
    expect(sent.size, "sanity: the broadcast scan found events").toBeGreaterThan(50);
    expect(uiFiles.length, "sanity: the UI scan found files").toBeGreaterThan(100);
    const unhandled = [...sent].filter((t) => !handled.has(t) && !(t in IGNORED_EVENTS)).sort();
    expect(unhandled, "handle these in useAgentEvents.ts, or list them in IGNORED_EVENTS").toEqual(
      [],
    );
    const stale = Object.keys(IGNORED_EVENTS).filter((t) => !sent.has(t));
    expect(stale, "the engine no longer sends these; drop them from IGNORED_EVENTS").toEqual([]);
  });
});
