// GODIK CODER keeps its own UI on Ken's engine (GODIK.md, "Frozen UI").
// godik-sync runs this right after `git merge --no-commit --no-ff <tag>`:
//   1. report: every upstream commit in HEAD..<tag> that touches a frozen path,
//      with the ones that look like security, CSP, auth or crash fixes flagged,
//      so nothing Ken changed there is dropped silently;
//   2. restore: frozen files go back to ours (HEAD), and files Ken added under
//      frozen paths are removed. Conflicts only inside frozen paths end there.
//
// Usage: node .github/ci/godik-ui-freeze.mjs --upstream <tag> [--summary <file>] [--report-only]
// Test:  node --test .github/ci/godik-ui-freeze.test.mjs
import { execFileSync } from "node:child_process";
import { appendFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** Our UI and what only it uses. A trailing "/" means everything under it. */
export const FROZEN_PATHS = [
  "gg-app/src/",
  "gg-app/live-preview/",
  "gg-app/index.html",
  // Scripts and tests that drive or read our UI's files.
  "gg-app/scripts/check-live-preview.mjs",
  "gg-app/scripts/check-motion-continuity.mjs",
  "gg-app/scripts/fixtures/motion-bridge.ts",
  "gg-app/scripts/design-tokens-css.test.mjs",
  "gg-app/scripts/motion-tokens.test.mjs",
  "gg-app/scripts/streaming-word-css.test.mjs",
  "gg-app/scripts/gen-godik-title.py",
  "gg-app/scripts/gen-home-title.py",
  "gg-app/scripts/gen-pixel-font.py",
  "gg-app/src-tauri/src/windows.rs",
  "gg-app/src-tauri/src/tray.rs",
  "packages/gg-engine/assets/skills/gg-guide/",
  "packages/gg-engine/src/core/gg-guide-skill.test.ts",
];

/** Under a frozen path but taken from Ken whole: the release notes (GODIK.md). */
export const NOT_FROZEN = ["gg-app/src/changelog.ts"];

export function isFrozen(file) {
  if (NOT_FROZEN.includes(file)) return false;
  return FROZEN_PATHS.some((p) => (p.endsWith("/") ? file.startsWith(p) : file === p));
}

const FLAGS = [
  [
    "security",
    /\b(security|secure|vulnerab\w*|cve-\d+|xss|exploit\w*|sanitiz\w*|escap(e|es|ed|ing)|injection|traversal|untrusted|leak\w*)\b/i,
  ],
  ["CSP", /\b(csp|content[- ]security[- ]policy|frame-src|connect-src|script-src)\b/i],
  [
    "auth",
    /\b(auth|authenticat\w*|oauth|login|log[- ]in|sign[- ]in|tokens?|credentials?|keychain|password|api[- ]key)\b/i,
  ],
  [
    "crash",
    /\b(crash\w*|panic\w*|hang\w*|freez\w*|deadlock\w*|white screen|blank screen|uncaught)\b/i,
  ],
];
const FIX_LINE =
  /\b(fix\w*|prevent\w*|harden\w*|block\w*|guard\w*|patch\w*|stop\w*|close[sd]?|refus\w*|reject\w*)\b/i;

/** Pure: the flags a text raises. */
export function classify(text) {
  return FLAGS.filter(([, re]) => re.test(text)).map(([name]) => name);
}

/** Pure: a commit's flags, from its subject and file names, and from body lines
 *  that describe a fix (a feature list that mentions "sign-in" isn't one). */
export function commitFlags(subject, body, files) {
  const fixLines = body.split("\n").filter((line) => FIX_LINE.test(line));
  return classify([subject, ...files, ...fixLines].join("\n"));
}

/** Pure: parse `git log --format=%x1e%h%x1f%s%x1f%b%x1d --name-only`. */
export function parseLog(raw) {
  return raw
    .split("\x1e")
    .filter((chunk) => chunk.trim())
    .map((chunk) => {
      const [head, names = ""] = chunk.split("\x1d");
      const [sha, subject, body = ""] = head.split("\x1f");
      const files = names
        .split("\n")
        .map((f) => f.trim())
        .filter(Boolean);
      return { sha: sha.trim(), subject: subject.trim(), body: body.trim(), files };
    });
}

/** Pure: one row per upstream commit that touched frozen files. */
export function frozenChanges(commits) {
  return commits
    .map((c) => ({ ...c, frozen: c.files.filter(isFrozen) }))
    .filter((c) => c.frozen.length > 0)
    .map((c) => ({
      sha: c.sha,
      files: c.frozen,
      summary: c.subject,
      flags: commitFlags(c.subject, c.body, c.frozen),
    }));
}

const SHOWN_FILES = 4;
const cell = (s) => s.replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();

function fileList(files) {
  const shown = files.slice(0, SHOWN_FILES).map((f) => `\`${cell(f)}\``);
  const more = files.length - SHOWN_FILES;
  return more > 0 ? `${shown.join(", ")} and ${more} more` : shown.join(", ");
}

/** Pure: the Markdown report for the run summary. */
export function renderReport(rows, tag) {
  const out = [`### Frozen UI: what Ken changed there in ${tag}`, ""];
  if (rows.length === 0) {
    out.push("Ken changed nothing in the frozen paths.", "");
    return out.join("\n");
  }
  const flagged = rows.filter((r) => r.flags.length > 0);
  out.push(
    `${rows.length} upstream commit(s) changed frozen paths; those changes were not taken (our UI was kept).` +
      (flagged.length
        ? ` **${flagged.length} look like security, CSP, auth or crash fixes: port them by hand** (GODIK.md, "Frozen UI").`
        : " None look like security, CSP, auth or crash fixes."),
    "",
    "Flags come from each commit's subject, its file names and the body lines that describe a fix, so skim the rest too. Every file of a commit: `git show --stat <commit>`.",
    "",
    "| | Commit | Files | Summary |",
    "|---|---|---|---|",
  );
  for (const r of [...flagged, ...rows.filter((x) => x.flags.length === 0)]) {
    const mark = r.flags.length ? `⚠️ ${r.flags.join(", ")}` : "";
    out.push(`| ${mark} | \`${r.sha}\` | ${fileList(r.files)} | ${cell(r.summary)} |`);
  }
  out.push("");
  return out.join("\n");
}

const git = (args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 << 20 });
const lines = (s) => s.split("\n").filter(Boolean);
const pathspecs = () => FROZEN_PATHS.map((p) => (p.endsWith("/") ? p.slice(0, -1) : p));

export function report(tag) {
  const raw = git([
    "log",
    "--no-merges",
    "--format=%x1e%h%x1f%s%x1f%b%x1d",
    "--name-only",
    `HEAD..${tag}`,
    "--",
    ...pathspecs(),
  ]);
  return frozenChanges(parseLog(raw));
}

/** Put every frozen file back to HEAD and drop what the merge added under frozen paths. */
export function restore() {
  const ours = lines(git(["ls-tree", "-r", "--name-only", "HEAD", "--", ...pathspecs()])).filter(
    isFrozen,
  );
  const oursSet = new Set(ours);
  const indexed = new Set(lines(git(["ls-files", "--", ...pathspecs()])));
  const added = [...indexed].filter((f) => isFrozen(f) && !oursSet.has(f));
  if (added.length) {
    git(["rm", "-q", "-f", "--cached", "--", ...added]);
    for (const f of added) rmSync(f, { force: true });
  }
  for (let i = 0; i < ours.length; i += 200)
    git(["checkout", "HEAD", "--", ...ours.slice(i, i + 200)]);
  return { restored: ours.length, removed: added };
}

function main(argv) {
  const arg = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const tag = arg("--upstream");
  if (!tag)
    throw new Error(
      "usage: godik-ui-freeze.mjs --upstream <tag> [--summary <file>] [--report-only]",
    );
  const rows = report(tag);
  const text = renderReport(rows, tag);
  console.log(text);
  const summary = arg("--summary");
  if (summary) appendFileSync(summary, `${text}\n`);
  for (const r of rows.filter((x) => x.flags.length))
    console.log(
      `::warning::Frozen UI: ${r.sha} looks like a ${r.flags.join("/")} fix: ${r.summary}`,
    );
  if (argv.includes("--report-only")) return;
  const { restored, removed } = restore();
  console.log(
    `Frozen UI: kept ours for ${restored} file(s); removed ${removed.length} file(s) Ken added there.`,
  );
  for (const f of removed) console.log(`  removed ${f}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1])
  main(process.argv.slice(2));
