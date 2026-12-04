import { afterAll, afterEach } from "vitest";
import { assertRealHomeUntouched, installRealHomeGuard } from "./real-home-guard.js";

installRealHomeGuard();
// Product code often catches file errors, so a blocked access is also reported here.
afterEach(assertRealHomeUntouched);
afterAll(assertRealHomeUntouched);
