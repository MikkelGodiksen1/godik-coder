# GODIK CODER: what differs from upstream, and how to merge upstream safely

GODIK CODER is a whitelabel fork of Ken Kai's GG Coder
(`upstream` = https://github.com/KenKaiii/gg-framework, `origin` =
https://github.com/MikkelGodiksen1/godik-coder). It is upstream plus a small,
fixed set of changes. Read this before merging an upstream tag or touching any
file listed below.

To list every fork change against the upstream tag main is on:

```bash
git describe --tags --match 'v[0-9]*' --abbrev=0 HEAD   # e.g. v0.97.5
git diff --stat v0.97.5 HEAD                            # the whole fork delta
git log --no-merges --oneline v0.97.5..HEAD             # fork commits, oldest last
```

**Where things live (since upstream v0.136):** the engine (`core/`, `tools/`,
`config.ts`, `system-prompt.ts`, gg-guide) is `packages/gg-engine/src`, and
shared HTTP types are `packages/gg-protocol`. `packages/ggcoder` keeps the
app sidecar (`app-sidecar*`), the CLI, chat/goals/motion agents and the TUI;
it imports the engine as `@kenkaiiii/gg-engine/internal/<path>.js`. Paths in
this file that start with `core/` or `tools/` are under `gg-engine/src`.

**The app's UI is ours, not Ken's** (since upstream v0.136): GODIK CODER runs
its classic interface on Ken's current engine. See _Frozen UI_ below.

## Golden rules

1. **Upstream wins, then re-apply ours**, except in the frozen UI paths (see
   _Frozen UI_). Take Ken's code for everything else he changed and put the
   fork's additions back on top. Never drop an upstream fix to keep a fork
   line: a fix Ken made in a frozen path is ported by hand.
2. **Never rename internal identifiers.** File names (`ken-*.ts`, `KenFace.tsx`),
   types, functions, `ken*`/`gg*` ids, routes, SSE event names (`ken_*`), CSS
   classes (`.ken-*`), settings keys and on-disk paths (`~/.gg`, `.gg/`,
   the `GG Motion` folder) keep upstream's names. Only display text is rebranded.
3. **Display names come from `brand.ts`**, never a hard-coded "Ken", "GG" or
   "GG Coder". See _Whitelabel_ below.
4. **`gg-app/src-tauri/tauri.conf.json` stays byte-identical to upstream**
   (version included). GODIK's identity lives in `tauri.macos.conf.json`.
5. **`gg-app/src/changelog.ts` and `packages/gg-engine/src/core/trophies/catalog*.ts`
   stay byte-identical to upstream.** They are rebranded at display time.
6. Never weaken or skip tests, never `--no-verify`, never force-push main.
7. Never run upstream's `/release` flow (npm publish, `v*` tags, `pnpm --filter gg-app bump`):
   that is Ken's release. This fork releases only through `godik-v*` tags.

## Whitelabel

| Upstream                                   | GODIK CODER                               | Constant                                   |
| ------------------------------------------ | ----------------------------------------- | ------------------------------------------ |
| Ken / Ken Kai (the mentor)                 | Godik                                     | `MENTOR_NAME`                              |
| `@Ken`                                     | `@Mentor` (`@ken` still works when typed) | `MENTOR_HANDLE`                            |
| GG / GG Coder (the coding agent)           | GC                                        | `CODER_NAME`                               |
| GG Goals / GG Chat / GG Motion             | GC Goals / GC Chat / GC Motion            | `GOALS_NAME` / `CHAT_NAME` / `MOTION_NAME` |
| "By Ken Kai" (CLI banners, agent identity) | By Godik                                  | `MAKER_NAME`                               |
| GG Coder (app, OAuth client, window title) | GODIK CODER                               | `APP_NAME`                                 |

**Two copies of the brand module, kept identical:**
`packages/gg-engine/src/core/brand.ts` (engine, sidecar, prompts, CLI; ggcoder
imports it as `@kenkaiiii/gg-engine/internal/core/brand.js`) and
`gg-app/src/brand.ts` (UI; gg-app can't import the engine).
`gg-app/src/brand.test.ts` fails if their code differs.

**Three ways a string gets branded:**

1. **Constants in our own strings.** UI labels, tooltips, toasts, the mentor's
   prompts (`ken-prompt.ts`, `ken-context.ts`, `max-gas.ts`, autopilot
   rule prompts), agent identities (`system-prompt.ts`, goals, chat, motion)
   and sidecar messages use the constants above.
2. **`brandText()` at display time** for upstream copy we don't edit:
   - release notes: `gg-app/src/changelog-brand.ts` wraps `changelog.ts`
     (What's New, About). Import `CHANGELOG`/`recentChangelog` from
     `./changelog-brand`, never from `./changelog`.
   - trophies: `buildTrophySnapshot` in `core/trophies/engine.ts`.
   - framework errors and the ChatGPT sign-in page: gg-ai's app identity,
     set once with `configureAppIdentity({ name: APP_NAME })` at sidecar start
     (`app-sidecar.ts`).
   - every error notice: `readChatError` in `gg-app/src/chat-error.ts` (covers
     gg-ai `formatError`, gg-agent hints and sidecar errors).
   - What's New highlight terms: `HIGHLIGHT_TERMS.map(brandText)`.

   `brandText` only rewrites whole words, so `Kencode`, `KenKaiii`, `GG_*` env
   vars, `GG-WORLD-PRIVACY.md`, `.gg/` paths and pixel-art rows are untouched.

3. **Guard:** the "whitelabel guard" test in `gg-app/src/brand.test.ts` scans
   `gg-app/src`, `gg-app/live-preview` and `src-tauri/src/tray.rs` for any hard-coded Ken / GG / GG Coder outside comments. When a
   merge brings a new upstream label, CI goes red and names the file:line. Fix it
   with a constant or `brandText`, not by adding it to the allowlist (that list
   is for things that must keep the upstream name, like the `GG Motion` folder).
   The guard covers those only: sidecar and other Rust strings need a manual grep (below).

**Persisted text keeps working.** The autopilot preamble and the
"`<mentor>` autopilot (injected)" label are written into session files and
matched on read. `autopilot-cycle.ts` keeps upstream's wording in
`AUTOPILOT_INJECTION_PREAMBLES` and `autopilotPreambleOf()` accepts both;
`session-preview.ts` lists both prefixes. Never remove the upstream entry: old
sessions would show the raw preamble as a user bubble.

**Look:** Godik's pixel face (`ken-face.ts`, 18x18 frames) and portrait
(`goal-ken-portrait.ts`) have blond hair with a fringe, the home title is
`assets/home/godik-coder-title.png` (`scripts/gen-godik-title.py`), and the
About page introduces Godik with no Skool/YouTube links. LICENSE and its
copyright line are untouched (MIT requires them).

**Deliberately still upstream-named:** the `GG Motion` folder on disk (renaming
it would orphan existing videos), internal benchmarks, the Windows/Linux
keep-awake ids, gg-core's CLI npm auto-update messages, model-facing strings
inside the Motion skills, and the CLI's ASCII "GG" logo. The CLI isn't shipped
by this fork.

## Frozen UI

Ken replaced the app's interface with his "Studio" (sidebar, icon rail, glass
windows, background sessions) in v0.122–v0.136. GODIK CODER keeps its classic
interface and takes only Ken's engine: gg-ai, gg-agent, gg-core, gg-protocol,
gg-engine, the ggcoder sidecar, the Rust proxy and process handling.

**Frozen paths** (the list lives in `.github/ci/godik-ui-freeze.mjs`,
`FROZEN_PATHS`):

- `gg-app/src/**`, `gg-app/live-preview/**`, `gg-app/index.html`
- `gg-app/src-tauri/src/windows.rs`, `tray.rs`
- `packages/gg-engine/assets/skills/gg-guide/**` and its test
  `packages/gg-engine/src/core/gg-guide-skill.test.ts` (the guide describes
  our UI, in brand names)
- the `gg-app/scripts` files that drive or read our UI: `check-live-preview.mjs`,
  `check-motion-continuity.mjs` (+ `fixtures/motion-bridge.ts`), the CSS and
  motion token tests, and the `gen-*.py` title and font generators

Not frozen, although under `gg-app/src`: `changelog.ts` (Ken's release notes,
taken whole as always). What's New therefore also lists Studio-only features.

**On every sync** godik-sync (and `./sync-upstream`) merges with
`--no-commit`, then runs `godik-ui-freeze.mjs`, which:

1. lists every upstream commit in `HEAD..<tag>` that touched a frozen path
   (commit, files, one-line summary) in the run summary, flagging the ones that
   look like **security, CSP, auth or crash fixes** (also as `::warning::`
   lines). Nothing Ken changed there is dropped without being listed;
2. puts our version of every frozen file back and removes files Ken added
   under frozen paths. Conflicts only inside frozen paths end there; any other
   conflict still stops the sync.

**Porting a Ken UI fix by hand:** read the report in the godik-sync run
summary (or run `node .github/ci/godik-ui-freeze.mjs --upstream v<x.y.z>
--report-only` before committing a local merge). For each flagged commit,
`git show <commit> -- <file>`, decide whether our UI has the same bug, and fix
it in our file in a normal commit on main. Never check out Ken's frozen files
wholesale.

**What keeps the classic UI working on the new engine:**

- `gg-app/src/contract.test.ts` (runs in Ken's CI, so in godik-gate): every
  `invoke("…")` in our UI is registered in `lib.rs`; every sidecar route the
  Rust proxy calls is still handled by the sidecar; every SSE event the
  sidecar broadcasts is handled in the UI or listed in `IGNORED_EVENTS` with a
  reason. When Ken breaks the contract, it goes red and names what's missing.
- `packages/ggcoder/src/app-sidecar-classic-ui-release.test.ts`: switching
  project or closing a window closes the session (our `windows.rs` never
  detaches it), because the classic UI can't show sessions working in the
  background.
- Our side of the engine's newer protocol: `useAgentEvents.ts` treats
  `run_stopped` as the end of a run that `run_end` missed; `history-rows.ts`
  drops stop markers and PR cards from reopened transcripts; the live-preview
  frame sends Ken's per-tab header (`frame/tab-id.ts`).
- Rust: `lib.rs` registers `open_image_data` (the image viewer) and not Ken's
  `reveal_window`, `open_session_window` and `set_tray_background`;
  `tray.rs` has a no-op `set_tray_windows` for Ken's `window_sessions.rs`.

## World

Upstream removed World (the 3D game) in v0.136, so the fork's `WORLD_ENABLED`
gate is gone too. If a merge ever brings World back, hide its entry points
again.

## Tests never touch the real `~/.gg`

`packages/gg-engine/src/test-support/` holds `isolated-home.ts` (a throwaway
home for the whole run), `real-home-guard.ts` (fails any test that reads or
writes the real `~/.gg`) and the `vitest-*` setup files. Both gg-engine's and
ggcoder's `vitest.config.ts` use them; gg-engine's `tsconfig.build.json`
leaves them out of `dist`.

## Fork features (beyond the rebrand)

| Feature                                                                                                                                                                                                           | Main files                                                                                                                                  |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| **Mentor key** in the deck: toggles `@Mentor` in front of the draft; on an empty composer fills "hvad siger du?" selected                                                                                         | `gg-app/src/mentor.ts`, `Deck.tsx`, `App.tsx`, `Composer.tsx`                                                                               |
| **Mentor takes images** (pasted/dropped/picked screenshots go to the mentor)                                                                                                                                      | `prompt-routes.ts`, `agent-session.ts`, `transcript-markers.ts`, `session-manager.ts`, `commands/agent.rs`, `agent.ts`                      |
| **Max Gas** deck key: the task goes to the mentor wrapped in a production-run brief; he answers with one runnable prompt                                                                                          | `gg-app/src/max-gas.ts`, `Deck.tsx`, `App.tsx`                                                                                              |
| **Autopilot deck key** + **user rules** in `.gg/autopilot-rules.md` ("if X, send Y"), fired rule named in the transcript                                                                                          | `core/autopilot-rules.ts`, `autopilot-verdict.ts`, `autopilot-cycle.ts`, `ken-context.ts`, `useAutopilot.ts`, `TranscriptRow.tsx`           |
| **Rule suggestions**: after a HUMAN stop, the user's reply can become a rule (card with Save/Dismiss)                                                                                                             | `core/autopilot-rule-suggestions.ts`, `RuleSuggestionCard.tsx`, `autopilot-runner.ts`, `route-context.ts`, Rust `agent_autopilot_rule_save` |
| **Mentor digest extras**: the user's other active goals, and `ask_user` questions GC asked                                                                                                                        | `core/goal-board.ts`, `core/ken-context.ts`, `app-sidecar/ken-context.ts`                                                                   |
| **Sent state for mentor prompts** (live, after reload, from other clients, when queued) and `prompt_accepted`                                                                                                     | `Markdown.tsx`, `markdown-prompt.ts`, `local-prompt-ids.ts`, `useAgentEvents.ts`, `prompt-routes.ts`, `autopilot-runner.ts`                 |
| **Multi-client ask_user**: answered or overtaken from another client (e.g. glasses via `POST /ask/:id`) reads as answered in every window                                                                         | `core/ask-user.ts`, `app-sidecar.ts`, `gg-app/src/ask-user.ts`, `useAgentEvents.ts`                                                         |
| **`mcp_add` tool**: the agent adds an MCP server after the user approves it in an ask band                                                                                                                        | `tools/mcp-add.ts`, `core/mcp/save-server.ts`, `app-sidecar.ts`                                                                             |
| **MCP OAuth refresh**, and live sessions reconnect after login                                                                                                                                                    | `core/mcp/oauth-refresh.ts`, `oauth-events.ts`, `oauth-store.ts`, `client.ts`, `mcp-routes.ts`, `mcp-tools.ts`                              |
| **Patch: mentor turns replay after the reply they followed** when a tool call was interrupted (`mapCustomEntriesInFileOrder`, `repairedCountAfter`)                                                               | `core/session-manager.ts`; guarded by `core/ken-turn-anchor.test.ts`                                                                        |
| **8D radio**: three stations in the title-bar radio play royalty-free streams through an ffmpeg 8D filter (sound circles the head every 8 s); needs mpv or ffmpeg                                                 | `core/radio-8d.ts` (+ test), small hooks in `core/radio.ts`                                                                                 |
| **Patch: stop the daemon's process tree synchronously on macOS Quit**                                                                                                                                             | `gg-app/src-tauri/src/process.rs`, `lib.rs`                                                                                                 |
| **Classic UI on Ken's engine** (frozen paths, contract gate, freeze report in godik-sync)                                                                                                                         | `.github/ci/godik-ui-freeze.mjs` (+ test), `gg-app/src/contract.test.ts`, `godik-sync.yml`, `sync-upstream`; see _Frozen UI_                |
| **Keychain guard**: no Claude Code process (sign-in or run) starts on a Mac without a reachable login keychain, so macOS never offers a keychain reset; the error says why and the sign-in button reads Try again | `gg-core/src/claude-code/keychain.ts` (+ test), `runtime.ts`, `sign-in.ts`, `core/claude-code/complete.ts`, `ProviderLoginModal.tsx`        |
| **Dictation** (Groq, da/en, Ctrl+Z)                                                                                                                                                                               | `core/dictation.ts`, the sidecar's `/dictation/transcribe`, Rust `agent_dictation_transcribe`, the UI's dictation hooks                     |

## Identity, updates and releases

- `gg-app/src-tauri/tauri.macos.conf.json`: product name `GODIK CODER`,
  bundle id `dk.godik.coder`, the fork's updater public key and endpoint
  (`releases/latest/download/latest.json` on origin). `gg-app/index.html`
  title is `GODIK CODER`.
- Releases go sync → gate → publish, and only a commit that passed Ken's CI
  ships:
  - `.github/workflows/godik-sync.yml` (every 6 h): picks Ken's newest app tag
    `v<x.y.z>` not yet shipped as `godik-v<x.y.z>`, merges it onto main
    locally with the UI frozen (its run summary lists what Ken changed in
    frozen paths; see _Frozen UI_), runs `ken-turn-anchor.test.ts`, pushes the result to a scratch
    branch `godik-gate/<tag>-<run id>` and starts `godik-gate.yml` there. It
    never pushes main, tags or releases. On a merge conflict it stops without
    pushing anything. Manual inputs: `upstream_tag` (ship that tag instead of
    the newest) and `dry_run` (run sync + gate even for a shipped tag, but
    publish only creates and deletes a throwaway prerelease).
  - `.github/workflows/godik-gate.yml` calls `ci.yml` on that exact commit.
    `.github/ci/godik-gate-decide.mjs` then requires every CI job to succeed.
    The one exception is the macOS **test** job cancelled before any Mac
    runner picked it up (no runner, no steps). The publish job then
    fast-forwards main to the tested SHA, tags `godik-v<x.y.z>`, creates the
    release and starts `godik-release.yml` (macOS Apple Silicon, ad-hoc
    signed, uploads `.app.tar.gz` + `.sig` + `latest.json`). If the gate
    blocks, main, tags and releases stay untouched and the scratch branch is
    kept. For a flaky job, use "Re-run failed jobs" on the gate run.
- Fork delta in Ken's `ci.yml`: one extra `workflow_call:` trigger under
  `on:`, which the gate needs. Keep it when merging. If Ken renames or removes
  CI jobs, the gate blocks until `REQUIRED` in `godik-gate-decide.mjs` is
  updated.
- Ken's `release.yml` only fires on `v*` tags; this fork only creates
  `godik-v*`, so it never runs here.
- Local: `./sync-upstream` merges `upstream/main`; `./godik-update` syncs,
  builds and installs the app into `~/Applications` (refuses while it's open).

## Merging an upstream tag (step by step)

1. Clean tree on main: `git status`, `git fetch upstream --tags`.
2. Merge in a throwaway worktree whose path has no spaces and is not under
   `/tmp` (see step 5), keeping the UI frozen:
   `git worktree add -b sync/v<x.y.z> ~/godik-sync main && cd ~/godik-sync &&
git merge --no-commit --no-ff v<x.y.z>; node .github/ci/godik-ui-freeze.mjs --upstream v<x.y.z>`.
   Read its report and port flagged fixes by hand (see _Frozen UI_).
3. Resolve the remaining conflicts with the rules above. Usual hot spots:
   - `gg-app/src-tauri/src/lib.rs`: Ken registers commands and state for his
     UI. Keep his engine and quit fixes; leave out what only his `windows.rs`
     or `tray.rs` defines (ours are frozen). `cargo check` tells you.
   - A red `contract.test.ts`: the engine dropped a route, command or event
     our UI uses. Adapt our UI (or the Rust proxy), not the engine.
   - `ken-prompt.ts` / `ken-context.ts`: take Ken's new wording, then put back
     `${MENTOR_NAME}`/`${CODER_NAME}`, the rules section and the digest extras.
     Keep the mentor's voice and rules as Ken wrote them.
   - `session-manager.ts`: if `ken-turn-anchor.test.ts` fails after the merge,
     Ken may have fixed the drift upstream; then drop our patch instead.
   - `tauri.conf.json`: take Ken's file whole.
   - `changelog.ts`, trophy catalogs: take Ken's files whole (no branding there).
4. Rebrand new upstream text:
   - `pnpm --filter gg-app exec vitest run src/brand.test.ts` lists new UI
     labels (only in non-frozen files, such as new Rust strings).
   - For the sidecar, prompts and errors, grep what the merge added:
     `git diff ORIG_HEAD -- packages | grep -E '^\+.*\b(Ken|GG|GG Coder)\b'`.
     Brand user- or model-visible text; leave ids, paths and comments.
5. Build the framework (gg-ai → gg-agent + gg-core → gg-protocol → gg-engine →
   ggcoder), then run each
   check: `pnpm check`, `pnpm lint`, `pnpm format:check`,
   `pnpm --filter gg-app test`, `pnpm --filter @kenkaiiii/gg-engine test`,
   `pnpm --filter @kenkaiiii/ggcoder test`, `node --test
.github/ci/godik-ui-freeze.test.mjs`, and `node
gg-app/scripts/check-live-preview.mjs` after `pnpm build`.
   Known local-only ggcoder failures on macOS, all passing in CI:
   `motion-blur` (a colour off by one level), `lsp/windows.test.ts` when the
   repo path contains a space, and `sandbox.test.ts` ("refuses a tool cache
   repointed at the SSH keys") when the checkout lives under `/tmp`. Anything
   else is real.
6. Fast-forward main to the merge, push, and let CI (`ci.yml`) go green. Then
   run godik-sync (`gh workflow run godik-sync.yml -f upstream_tag=v<x.y.z>`):
   it runs CI on main's HEAD itself before tagging and releasing. Tag
   `godik-v<x.y.z>` by hand only if godik-sync isn't going to do it.
