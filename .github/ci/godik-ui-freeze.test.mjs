// Run: node --test .github/ci/godik-ui-freeze.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  classify,
  commitFlags,
  frozenChanges,
  isFrozen,
  parseLog,
  renderReport,
  report,
  restore,
} from "./godik-ui-freeze.mjs";

test("frozen paths cover our UI and nothing of the engine", () => {
  assert.ok(isFrozen("gg-app/src/App.tsx"));
  assert.ok(isFrozen("gg-app/live-preview/frame/main.tsx"));
  assert.ok(isFrozen("gg-app/src-tauri/src/windows.rs"));
  assert.ok(isFrozen("packages/gg-engine/assets/skills/gg-guide/references/settings.md"));
  assert.ok(!isFrozen("gg-app/src-tauri/src/lib.rs"));
  assert.ok(!isFrozen("gg-app/src-tauri/tauri.conf.json"));
  assert.ok(!isFrozen("gg-app/src-old/App.tsx"));
  assert.ok(!isFrozen("packages/ggcoder/src/app-sidecar.ts"));
});

test("flags security, CSP, auth and crash fixes", () => {
  assert.deepEqual(classify("Escape pasted HTML in the transcript"), ["security"]);
  assert.deepEqual(classify("Tighten CSP frame-src for previews"), ["CSP"]);
  assert.deepEqual(classify("Fix Claude sign-in loop"), ["auth"]);
  assert.deepEqual(classify("Don't crash when history is empty"), ["crash"]);
  assert.deepEqual(classify("Polish the sidebar spacing"), []);
});

test("flags fixes from body lines that describe one, not from feature lists", () => {
  assert.deepEqual(
    commitFlags("Add a sidebar", "- New sign-in screen\n- Search", ["gg-app/src/A.tsx"]),
    [],
  );
  assert.deepEqual(
    commitFlags("Polish", "- Fix the sign-in loop after a token refresh", ["gg-app/src/A.tsx"]),
    ["auth"],
  );
  assert.deepEqual(commitFlags("Polish", "", ["gg-app/src/auth-errors.ts"]), ["auth"]);
});

test("reports one row per commit with its frozen files, flagged rows first", () => {
  const raw =
    "\x1eabc1234\x1fPolish the sidebar\x1f\x1d\ngg-app/src/Sidebar.tsx\ngg-app/src-tauri/src/lib.rs\ngg-app/src/changelog.ts\n" +
    "\x1edef5678\x1fFix a crash on reopen\x1fThe app showed a white screen.\x1d\ngg-app/src/App.tsx\n" +
    "\x1e0001111\x1fUpdate gg-app to v9\x1f\x1d\ngg-app/src/changelog.ts\n";
  const rows = frozenChanges(parseLog(raw));
  assert.deepEqual(rows, [
    { sha: "abc1234", files: ["gg-app/src/Sidebar.tsx"], summary: "Polish the sidebar", flags: [] },
    {
      sha: "def5678",
      files: ["gg-app/src/App.tsx"],
      summary: "Fix a crash on reopen",
      flags: ["crash"],
    },
  ]);
  const md = renderReport(rows, "v9.9.9");
  assert.match(md, /2 upstream commit\(s\) changed frozen paths/);
  assert.match(md, /1 look like security, CSP, auth or crash fixes: port them by hand/);
  assert.ok(md.indexOf("def5678") < md.indexOf("abc1234"), "flagged rows come first");
  assert.match(
    md,
    /\| ⚠️ crash \| `def5678` \| `gg-app\/src\/App.tsx` \| Fix a crash on reopen \|/,
  );
  const many = renderReport(
    [{ sha: "a", files: ["1", "2", "3", "4", "5", "6"], summary: "s", flags: [] }],
    "v1",
  );
  assert.match(many, /`4` and 2 more/);
  assert.match(renderReport([], "v1"), /Ken changed nothing in the frozen paths/);
});

test("after a merge, keeps ours in frozen paths, drops Ken's additions, keeps his engine", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "godik-freeze-"));
  const cwd = process.cwd();
  t.after(() => {
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
  });
  const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  const put = (file, text) => {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), text);
  };
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  put("gg-app/src/App.tsx", "base\n");
  put("gg-app/src/changelog.ts", "base\n");
  put("gg-app/src-tauri/src/lib.rs", "base\n");
  git("add", ".");
  git("commit", "-q", "-m", "base");
  git("checkout", "-q", "-b", "ken");
  put("gg-app/src/App.tsx", "ken studio\n");
  put("gg-app/src/Sidebar.tsx", "ken sidebar\n");
  put("gg-app/src/changelog.ts", "ken notes\n");
  put("gg-app/src-tauri/src/lib.rs", "ken engine\n");
  git("add", ".");
  git("commit", "-q", "-m", "Studio UI; fix auth token refresh");
  git("tag", "v2");
  git("checkout", "-q", "main");
  put("gg-app/src/App.tsx", "godik classic\n");
  git("commit", "-q", "-am", "classic UI");
  try {
    git("merge", "--no-commit", "--no-ff", "v2");
  } catch {
    // App.tsx conflicts: it is frozen, so restore resolves it.
  }
  process.chdir(dir);
  const rows = report("v2");
  assert.deepEqual(
    rows.map((r) => [r.files, r.flags]),
    [[["gg-app/src/App.tsx", "gg-app/src/Sidebar.tsx"], ["auth"]]],
  );
  restore();
  assert.equal(git("diff", "--name-only", "--diff-filter=U"), "");
  assert.equal(readFileSync(path.join(dir, "gg-app/src/App.tsx"), "utf8"), "godik classic\n");
  assert.ok(!existsSync(path.join(dir, "gg-app/src/Sidebar.tsx")));
  assert.equal(git("ls-files", "gg-app/src/Sidebar.tsx"), "");
  assert.equal(readFileSync(path.join(dir, "gg-app/src-tauri/src/lib.rs"), "utf8"), "ken engine\n");
  assert.equal(readFileSync(path.join(dir, "gg-app/src/changelog.ts"), "utf8"), "ken notes\n");
});
