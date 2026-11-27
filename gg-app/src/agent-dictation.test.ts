// @vitest-environment jsdom
import { invoke } from "@tauri-apps/api/core";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  getCurrentWebviewWindow: () => ({ label: "main" }),
}));

import { transcribeDictation } from "./agent";

describe("transcribeDictation bridge", () => {
  beforeEach(() => {
    vi.mocked(invoke).mockReset();
    vi.mocked(invoke).mockResolvedValueOnce(1234);
  });

  it("waits for the session, then sends the audio through the Rust proxy", async () => {
    vi.mocked(invoke).mockResolvedValueOnce({ text: "Hej verden" });
    await expect(transcribeDictation("QUJD", "audio/webm")).resolves.toBe("Hej verden");
    expect(invoke).toHaveBeenNthCalledWith(2, "agent_dictation_transcribe", {
      audio: "QUJD",
      mimeType: "audio/webm",
    });
  });

  it.each([null, {}, { text: 42 }])("rejects a malformed result: %j", async (response) => {
    vi.mocked(invoke).mockResolvedValueOnce(response);
    await expect(transcribeDictation("QUJD", "audio/webm")).rejects.toThrow(
      "Transcription came back unreadable. Try again.",
    );
  });

  it("passes the sidecar's message through", async () => {
    vi.mocked(invoke).mockRejectedValueOnce("Groq rejected the dictation API key.");
    await expect(transcribeDictation("QUJD", "audio/webm")).rejects.toBe(
      "Groq rejected the dictation API key.",
    );
  });
});
