import { execFile, spawnSync } from "node:child_process";
import fs, { readFileSync } from "node:fs";
import fsp, { writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { getAppPaths } from "@kenkaiiii/gg-core";
import { afterEach, describe, expect, it } from "vitest";
import { isProtectedPath, realHomes } from "./isolated-home.js";
import { assertRealHomeUntouched, takeRealHomeViolations } from "./real-home-guard.js";

// Never exists, and the guard refuses before anything reaches the disk.
const REAL_HOME = realHomes().at(-1)!;
const REAL = path.join(REAL_HOME, ".gg", "guard-probe-does-not-exist.json");
const PRINT_HOME = "process.stdout.write(require('node:os').homedir())";

describe("real home guard", () => {
  afterEach(() => void takeRealHomeViolations());

  it("runs every test, and its children, in a throwaway home", () => {
    expect(realHomes()).not.toContain(os.homedir());
    expect(realHomes()).not.toContain(getAppPaths().agentDir.replace(/[\\/]\.gg$/, ""));
    const child = spawnSync(process.execPath, ["-e", PRINT_HOME], { encoding: "utf8" });
    expect(child.stdout).toBe(os.homedir());
  });

  it("has the profile folders native Windows programs look for", () => {
    for (const name of ["Local", "Roaming"]) {
      expect(fs.statSync(path.join(os.homedir(), "AppData", name)).isDirectory()).toBe(true);
    }
  });

  it("gives a child with no home in its environment the throwaway one", () => {
    const child = spawnSync(process.execPath, ["-e", PRINT_HOME], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
    });
    expect(child.stdout).toBe(os.homedir());
  });

  it.each([
    ["fs default import", () => fs.existsSync(REAL)],
    ["fs named import", () => readFileSync(REAL)],
    ["fs/promises default import", () => fsp.readFile(REAL)],
    ["fs/promises named import", () => writeFile(REAL, "x")],
    ["file URL", () => fs.statSync(pathToFileURL(REAL))],
    ["second path", () => fs.renameSync(path.join(os.tmpdir(), "nope"), REAL)],
    ["child", () => spawnSync("node", [], { env: { HOME: REAL_HOME } })],
    ["promisified child", () => promisify(execFile)("node", [], { env: { HOME: REAL_HOME } })],
  ])("blocks and reports the real home through %s", (_name, use) => {
    expect(use).toThrow(/real home/);
    // Code under test may swallow that error; the report still fails the test.
    expect(assertRealHomeUntouched).toThrow(/real ~\/\.gg/);
  });

  it("only protects GG's own folders", () => {
    expect(isProtectedPath(path.join(REAL_HOME, ".gg"))).toBe(true);
    expect(isProtectedPath(path.join(REAL_HOME, ".gg-tasks", "projects"))).toBe(true);
    expect(isProtectedPath(path.join(REAL_HOME, ".ggx"))).toBe(false);
    expect(isProtectedPath(path.join(REAL_HOME, "project", ".gg"))).toBe(false);
    expect(isProtectedPath(path.join(os.homedir(), ".gg"))).toBe(false);
  });
});
