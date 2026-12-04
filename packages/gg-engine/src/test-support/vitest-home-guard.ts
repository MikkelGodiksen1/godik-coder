import { setKeychainCheck } from "@kenkaiiii/gg-core";
import { afterAll, afterEach } from "vitest";
import { assertRealHomeUntouched, installRealHomeGuard } from "./real-home-guard.js";

installRealHomeGuard();
// The throwaway test home has no keychain, and tests must never reach the real one.
setKeychainCheck(async () => {});
// Product code often catches file errors, so a blocked access is also reported here.
afterEach(assertRealHomeUntouched);
afterAll(assertRealHomeUntouched);
