import fs from "node:fs/promises";
import { isolateTestHome } from "./isolated-home.js";

/** Removes the throwaway home after the run (Windows may still hold files for a moment). */
export default function setup(): () => Promise<void> {
  const home = isolateTestHome();
  return async () => {
    await fs
      .rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
      .catch(() => {});
  };
}
