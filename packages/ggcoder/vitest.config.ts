import os from "node:os";
import path from "node:path";
import { defineConfig } from "vitest/config";
import { isolateTestHome } from "../gg-engine/src/test-support/isolated-home.ts";

// Before any worker starts: no test may read or write the user's real ~/.gg.
// GODIK CODER: the guard lives in gg-engine, which runs it for its own tests too.
isolateTestHome();

// Workspace packages resolve to their src/, so tests need no build. Vite's
// default conditions are listed too because setting the option replaces them.
const conditions = ["@kenkaiiii/source", "module", "node", "development|production"];

export default defineConfig({
  resolve: { conditions },
  ssr: { resolve: { conditions } },
  test: {
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    globalSetup: ["../gg-engine/src/test-support/vitest-global-setup.ts"],
    setupFiles: ["../gg-engine/src/test-support/vitest-home-guard.ts"],
    // Ink suppresses incremental frame writes when `is-in-ci` detects CI
    // (CI=true on GitHub Actions), which empties every rendered frame and
    // breaks all TUI rendering assertions. Force non-CI inside test workers.
    env: {
      CI: "false",
      CONTINUOUS_INTEGRATION: "false",
      // Edit-regression telemetry from fake test edits must never land in the
      // user's real ~/.gg/edit-quality.jsonl.
      GG_EDIT_TELEMETRY_PATH: path.join(os.tmpdir(), "gg-vitest-edit-quality.jsonl"),
    },
    // The session/compaction suites persist real sessions and checkpoints to a
    // temp project on disk. Those filesystem round-trips are several times
    // slower on the Windows runner, where cases that finish in ~1s locally have
    // crossed vitest's 5s default and failed the blocking Windows gate. Give
    // them headroom; a genuinely hung test still fails, just later.
    testTimeout: 20_000,
    hookTimeout: 20_000,
  },
});
