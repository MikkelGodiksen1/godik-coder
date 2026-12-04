import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import { fileURLToPath } from "node:url";
import util from "node:util";
import { isProtectedPath, realHomes } from "./isolated-home.js";

type AnyFunction = (this: unknown, ...args: unknown[]) => unknown;

const STATE = Symbol.for("gg.test.realHomeGuard");
interface GuardState {
  homes: string[];
  violations: string[];
}
const holder = globalThis as typeof globalThis & { [STATE]?: GuardState };

/** These take a second path. */
const TWO_PATHS = /^(?:copyFile|cp|rename|link|symlink)(?:Sync)?$/;
const CHILD_FUNCTIONS = [
  "spawn",
  "spawnSync",
  "exec",
  "execSync",
  "execFile",
  "execFileSync",
  "fork",
] as const;

function asPath(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (Buffer.isBuffer(value)) return value.toString();
  if (value instanceof URL && value.protocol === "file:") return fileURLToPath(value);
  return undefined;
}

function refuse(state: GuardState, what: string): never {
  state.violations.push(what);
  throw new Error(`Test blocked: ${what}`);
}

/** Keep names, statics (realpath.native) and util.promisify's hook on the wrapper. */
function wrap(original: AnyFunction, check: (args: unknown[]) => unknown[]): AnyFunction {
  const wrapped: AnyFunction = function (...args) {
    return original.apply(this, check(args));
  };
  const statics: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(original);
  const custom = (original as { [util.promisify.custom]?: AnyFunction })[util.promisify.custom];
  if (custom) {
    statics[util.promisify.custom] = { value: (...args: unknown[]) => custom(...check(args)) };
  }
  Object.defineProperties(wrapped, statics);
  return wrapped;
}

function guardFileFunctions(state: GuardState, module: object, label: string): void {
  const target = module as Record<string, unknown>;
  for (const [name, value] of Object.entries(Object.getOwnPropertyDescriptors(module))) {
    if (typeof value.value !== "function" || !/^[a-z]/.test(name) || !value.writable) continue;
    target[name] = wrap(value.value as AnyFunction, (args) => {
      for (const arg of TWO_PATHS.test(name) ? args.slice(0, 2) : args.slice(0, 1)) {
        const file = asPath(arg);
        if (file?.toLowerCase().includes(".gg") && isProtectedPath(file, state.homes)) {
          refuse(state, `${label}.${name} used the real home: ${file}`);
        }
      }
      return args;
    });
  }
}

/** A child must not get the real home; one given no home at all would fall back to it. */
function guardChildren(state: GuardState): void {
  const target = childProcess as unknown as Record<string, AnyFunction>;
  for (const name of CHILD_FUNCTIONS) {
    target[name] = wrap(target[name]!, (args) => {
      const at = args.findIndex((a) => typeof a === "object" && a !== null && !Array.isArray(a));
      const options = at < 0 ? undefined : (args[at] as { env?: NodeJS.ProcessEnv });
      const env = options?.env;
      if (!env) return args;
      for (const key of ["HOME", "USERPROFILE"]) {
        if (env[key] && state.homes.includes(env[key])) {
          refuse(state, `child_process.${name} was given the real home (${key})`);
        }
      }
      const filled = {
        ...env,
        HOME: env.HOME ?? process.env.HOME,
        USERPROFILE: env.USERPROFILE ?? process.env.USERPROFILE,
      };
      return args.map((arg, i) => (i === at ? { ...options, env: filled } : arg));
    });
  }
}

export function installRealHomeGuard(): void {
  if (holder[STATE]) return;
  const state: GuardState = { homes: realHomes(), violations: [] };
  holder[STATE] = state;
  guardFileFunctions(state, fs, "fs");
  guardFileFunctions(state, fs.promises, "fs.promises");
  guardChildren(state);
  syncBuiltinESMExports();
}

/** The blocked accesses so far; reading them clears them. */
export function takeRealHomeViolations(): string[] {
  return holder[STATE]?.violations.splice(0) ?? [];
}

export function assertRealHomeUntouched(): void {
  const violations = takeRealHomeViolations();
  if (holder[STATE]?.homes.includes(os.homedir())) {
    violations.push("os.homedir() is the real home");
  }
  if (violations.length > 0) {
    throw new Error(`This test used the user's real ~/.gg:\n- ${violations.join("\n- ")}`);
  }
}
