import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { APP_NAME } from "@kenkaiiii/gg-engine/internal/core/brand.js";
import { describe, expect, it } from "vitest";

// GODIK CODER: gg-ai's app identity names the app on the ChatGPT sign-in page
// and in framework errors. The sidecar sets it once at startup, before any
// sign-in or run, so this pins the wiring in source.
describe("app identity in the sidecar", () => {
  it("names the app GODIK CODER before the app dirs are set up", async () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const sidecar = await fs.readFile(path.join(dir, "app-sidecar.ts"), "utf8");
    const configured = sidecar.indexOf("configureAppIdentity({ name: APP_NAME });");
    expect(configured).toBeGreaterThan(-1);
    expect(configured).toBeLessThan(sidecar.indexOf("const paths = await ensureAppDirs();"));
    expect(APP_NAME).toBe("GODIK CODER");
  });
});
