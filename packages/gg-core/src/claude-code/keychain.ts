import { execFile } from "node:child_process";
import fs from "node:fs";

/** The Mac's login keychain can't be reached, so no Claude Code process was started. */
export class KeychainUnavailableError extends Error {
  constructor(reason: string) {
    super(
      `Your Mac's login keychain can't be reached (${reason}). Claude keeps its login there, so nothing was started and your keychain was not changed. Open Keychain Access, make sure your login keychain is there and unlocked, then try again.`,
    );
    this.name = "KeychainUnavailableError";
  }
}

export interface KeychainProbe {
  /** Runs `security default-keychain -d user`; never prompts. */
  defaultKeychain: () => Promise<{ code: number | null; stdout: string; stderr: string }>;
  exists: (file: string) => boolean;
}

/**
 * Pure: throws unless the user's default keychain exists on disk. Claude Code
 * stores its login in that keychain; started without one, macOS offers to
 * reset or create a keychain, which must never come from GODIK CODER.
 */
export async function checkMacKeychain(probe: KeychainProbe): Promise<void> {
  let result: Awaited<ReturnType<KeychainProbe["defaultKeychain"]>>;
  try {
    result = await probe.defaultKeychain();
  } catch (err) {
    throw new KeychainUnavailableError(err instanceof Error ? err.message : String(err));
  }
  const file = /"([^"]+)"/.exec(result.stdout)?.[1];
  if (result.code !== 0 || !file) {
    const detail = result.stderr
      .trim()
      .split("\n")
      .pop()
      ?.replace(/^security:\s*/, "");
    throw new KeychainUnavailableError(detail || "no default keychain is set");
  }
  // A keychain listed as `login.keychain` lives on disk as `login.keychain-db`.
  if (!probe.exists(file) && !probe.exists(`${file}-db`)) {
    throw new KeychainUnavailableError(`${file} is missing`);
  }
}

const macProbe: KeychainProbe = {
  defaultKeychain: () =>
    new Promise((resolve, reject) => {
      execFile(
        "/usr/bin/security",
        ["default-keychain", "-d", "user"],
        { timeout: 5000 },
        (err, stdout, stderr) => {
          if (err && typeof err.code !== "number") return reject(err);
          resolve({ code: err ? (err.code as number) : 0, stdout, stderr });
        },
      );
    }),
  exists: (file) => fs.existsSync(file),
};

let check: () => Promise<void> =
  process.platform === "darwin" ? () => checkMacKeychain(macProbe) : async () => {};

/** Throws a KeychainUnavailableError on a Mac whose login keychain is missing. */
export function assertKeychainReachable(): Promise<void> {
  return check();
}

/** Tests: replace the check (pass nothing to restore the platform's own). */
export function setKeychainCheck(fn?: () => Promise<void>): void {
  check = fn ?? (process.platform === "darwin" ? () => checkMacKeychain(macProbe) : async () => {});
}
