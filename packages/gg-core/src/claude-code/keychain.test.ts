import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertKeychainReachable,
  checkMacKeychain,
  KeychainUnavailableError,
  setKeychainCheck,
  type KeychainProbe,
} from "./keychain.js";
import { signInWithClaudeCode } from "./sign-in.js";

const probe = (
  result: { code: number | null; stdout: string; stderr: string },
  onDisk: string[] = [],
): KeychainProbe => ({
  defaultKeychain: async () => result,
  exists: (file) => onDisk.includes(file),
});

describe("checkMacKeychain", () => {
  it("passes when the default keychain is on disk", async () => {
    const file = "/Users/me/Library/Keychains/login.keychain-db";
    await expect(
      checkMacKeychain(probe({ code: 0, stdout: `    "${file}"\n`, stderr: "" }, [file])),
    ).resolves.toBeUndefined();
  });

  it("accepts a keychain listed without its -db suffix", async () => {
    const file = "/Users/me/Library/Keychains/login.keychain";
    await expect(
      checkMacKeychain(probe({ code: 0, stdout: `"${file}"`, stderr: "" }, [`${file}-db`])),
    ).resolves.toBeUndefined();
  });

  it("refuses when macOS has no default keychain (the reset-prompt case)", async () => {
    const err = await checkMacKeychain(
      probe({
        code: 1,
        stdout: "",
        stderr:
          "security: SecKeychainCopyDomainDefault user: A default keychain could not be found.\n",
      }),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(KeychainUnavailableError);
    expect((err as Error).message).toMatch(/A default keychain could not be found/);
    expect((err as Error).message).toMatch(/your keychain was not changed/);
    expect((err as Error).message).toMatch(/try again\.$/);
  });

  it("refuses when the listed keychain file is gone", async () => {
    await expect(
      checkMacKeychain(probe({ code: 0, stdout: '"/gone/login.keychain-db"', stderr: "" })),
    ).rejects.toThrow(/\/gone\/login\.keychain-db is missing/);
  });

  it("refuses when the probe can't run", async () => {
    const failing: KeychainProbe = {
      defaultKeychain: async () => {
        throw new Error("timed out");
      },
      exists: () => true,
    };
    await expect(checkMacKeychain(failing)).rejects.toThrow(KeychainUnavailableError);
  });
});

describe("Claude sign-in without a keychain", () => {
  afterEach(() => setKeychainCheck());

  it("starts nothing (no download, no Claude Code) and says why", async () => {
    setKeychainCheck(async () => {
      throw new KeychainUnavailableError("A default keychain could not be found.");
    });
    const callbacks = { onOpenUrl: vi.fn(), onStatus: vi.fn(), onPromptCode: vi.fn() };
    const auth = { setClaudeCodeLogin: vi.fn() };
    const onProgress = vi.fn();
    await expect(
      signInWithClaudeCode(auth, callbacks, {
        binary: "/definitely/not/claude",
        onProgress,
      }),
    ).rejects.toBeInstanceOf(KeychainUnavailableError);
    expect(callbacks.onStatus).not.toHaveBeenCalled();
    expect(callbacks.onOpenUrl).not.toHaveBeenCalled();
    expect(onProgress).not.toHaveBeenCalled();
    expect(auth.setClaudeCodeLogin).not.toHaveBeenCalled();
    await expect(assertKeychainReachable()).rejects.toThrow(/try again/);
  });
});
