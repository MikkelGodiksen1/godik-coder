import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Set for test workers: the user's real home folders, as a JSON list. */
export const REAL_HOMES_ENV = "GG_TEST_REAL_HOMES";
const TEST_HOME_ENV = "GG_TEST_HOME";
/** What lives in the real home and must never be touched by a test. */
const PROTECTED_DIRS = [".gg", ".gg-tasks"];

const fold = (p: string): string => (process.platform === "linux" ? p : p.toLowerCase());

function withRealpath(dir: string): string[] {
  try {
    return [path.resolve(dir), fs.realpathSync.native(dir)];
  } catch {
    return [path.resolve(dir)];
  }
}

/** userInfo() ignores $HOME, so it still names the real home when $HOME is already fake. */
function accountHome(): string[] {
  try {
    return [os.userInfo().homedir];
  } catch {
    return [];
  }
}

export function realHomes(): string[] {
  const saved = process.env[REAL_HOMES_ENV];
  if (saved) return JSON.parse(saved) as string[];
  return [...new Set([os.homedir(), ...accountHome()].filter(Boolean).flatMap(withRealpath))];
}

/** True for the real `~/.gg` / `~/.gg-tasks` and everything inside them. */
export function isProtectedPath(file: string, homes: readonly string[] = realHomes()): boolean {
  const target = fold(path.resolve(file));
  return homes.some((home) =>
    PROTECTED_DIRS.some((dir) => {
      const root = fold(path.join(home, dir));
      return target === root || target.startsWith(root + path.sep);
    }),
  );
}

function realBrowsersPath(home: string): string {
  if (process.platform === "darwin") return path.join(home, "Library", "Caches", "ms-playwright");
  if (process.platform === "win32") return path.join(home, "AppData", "Local", "ms-playwright");
  return path.join(home, ".cache", "ms-playwright");
}

/**
 * Give this process, and every worker and child it starts, a throwaway home.
 * Windows reads USERPROFILE (then HOMEDRIVE+HOMEPATH), everyone else HOME.
 */
export function isolateTestHome(): string {
  const existing = process.env[TEST_HOME_ENV];
  if (existing && fs.existsSync(existing)) return existing;
  const homes = realHomes();
  process.env[REAL_HOMES_ENV] = JSON.stringify(homes);
  // Installed test browsers are read-only; without this the browser tests would skip.
  process.env.PLAYWRIGHT_BROWSERS_PATH ??= realBrowsersPath(homes.at(-1) ?? os.homedir());

  for (const [name, value] of Object.entries(process.env)) {
    if (value === undefined || name === REAL_HOMES_ENV) continue;
    if (name.toUpperCase() === "PATH") {
      process.env[name] = value
        .split(path.delimiter)
        .filter((dir) => dir && !isProtectedPath(dir, homes))
        .join(path.delimiter);
    } else if (path.isAbsolute(value) && isProtectedPath(value, homes)) {
      delete process.env[name];
    }
  }

  // Not in the temp folder or this package: tests check that an agent working in
  // either may not write to the home. The repo's own node_modules is outside both.
  const repo = fileURLToPath(new URL("../../../../", import.meta.url));
  const base = path.join(repo, "node_modules", ".gg-test-homes");
  fs.mkdirSync(base, { recursive: true });
  const home = fs.mkdtempSync(path.join(fs.realpathSync.native(base), "home-"));
  // Windows resolves a program's known folders from the profile and fails if they are missing.
  for (const name of ["Local", "Roaming"]) {
    fs.mkdirSync(path.join(home, "AppData", name), { recursive: true });
  }
  process.env[TEST_HOME_ENV] = home;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  delete process.env.HOMEDRIVE;
  delete process.env.HOMEPATH;
  return home;
}
