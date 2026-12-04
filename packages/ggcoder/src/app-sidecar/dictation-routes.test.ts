import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DICTATION_MODEL,
  GROQ_TRANSCRIPTIONS_URL,
  loadGroqApiKey,
} from "@kenkaiiii/gg-engine/internal/core/dictation.js";
import { handleTranscribeBody } from "./dictation-routes.js";

const KEY = "gsk_test0000000000000000000000000000";
const AUDIO = Buffer.from("fake opus bytes").toString("base64");
const body = (extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ audio: AUDIO, mimeType: "audio/webm;codecs=opus", ...extra });

function groq(status: number, payload: unknown): ReturnType<typeof vi.fn<typeof fetch>> {
  return vi.fn<typeof fetch>(async () =>
    Response.json(payload, { status, headers: { "content-type": "application/json" } }),
  );
}

describe("POST /dictation/transcribe", () => {
  const loadKey = async (): Promise<string> => KEY;

  it("sends the audio to Groq's whisper-large-v3-turbo with the language left to auto-detect", async () => {
    const fetch = groq(200, { text: "  Hej, kan du fixe the build?  " });

    const out = await handleTranscribeBody(body(), { fetch, loadKey });

    expect(out).toEqual({ status: 200, body: { text: "Hej, kan du fixe the build?" } });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0] ?? [];
    expect(url).toBe(GROQ_TRANSCRIPTIONS_URL);
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${KEY}`);
    const form = init?.body;
    expect(form).toBeInstanceOf(FormData);
    if (!(form instanceof FormData)) return;
    expect(form.get("model")).toBe(DICTATION_MODEL);
    expect(form.get("response_format")).toBe("verbose_json");
    expect(form.has("language")).toBe(false);
    const file = form.get("file");
    expect(file).toBeInstanceOf(File);
    if (!(file instanceof File)) return;
    expect(file.name).toBe("dictation.webm");
    expect(file.type).toBe("audio/webm");
    expect(Buffer.from(await file.arrayBuffer()).toString()).toBe("fake opus bytes");
  });

  it("names Safari's mp4 recordings so Groq accepts them", async () => {
    const fetch = groq(200, { text: "ok" });
    await handleTranscribeBody(body({ mimeType: "audio/mp4" }), { fetch, loadKey });
    const form = fetch.mock.calls[0]?.[1]?.body;
    const file = form instanceof FormData ? form.get("file") : null;
    expect(file instanceof File ? file.name : null).toBe("dictation.mp4");
  });

  it.each(["Danish", "English"])("keeps a recording detected as %s in one call", async (lang) => {
    const fetch = groq(200, { text: "Kør the tests", language: lang });
    const out = await handleTranscribeBody(body(), { fetch, loadKey });
    expect(out).toEqual({ status: 200, body: { text: "Kør the tests" } });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("redoes a recording detected as another language as Danish", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        Response.json({ text: "Hei, kjøre testene igjen", language: "Norwegian" }),
      )
      .mockResolvedValueOnce(
        Response.json({ text: " Hej, køre testene igen ", language: "Danish" }),
      );
    const out = await handleTranscribeBody(body(), { fetch, loadKey });
    expect(out).toEqual({ status: 200, body: { text: "Hej, køre testene igen" } });
    expect(fetch).toHaveBeenCalledTimes(2);
    const retry = fetch.mock.calls[1]?.[1]?.body;
    expect(retry instanceof FormData ? retry.get("language") : null).toBe("da");
  });

  it.each([
    [401, "Groq rejected the dictation API key. Update it in ~/.gg/groq.json or GROQ_API_KEY."],
    [413, "The recording is too long for Groq to transcribe. Try a shorter one."],
    [429, "Groq's rate limit was reached. Wait a moment and try dictating again."],
    [400, "Groq couldn't read the recording. Try recording again."],
    [503, "Groq's transcription service is having trouble (HTTP 503). Try again in a moment."],
  ])(
    "turns Groq HTTP %i into a clear message, not the provider's text",
    async (status, message) => {
      const raw = { error: { message: `Invalid API Key ${KEY}`, type: "invalid_request_error" } };
      const out = await handleTranscribeBody(body(), { fetch: groq(status, raw), loadKey });

      expect(out).toEqual({ status: 502, body: { error: message } });
      expect(JSON.stringify(out)).not.toContain(KEY);
      expect(JSON.stringify(out)).not.toContain("invalid_request_error");
    },
  );

  it("reports a network failure without the raw error", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => {
      throw new TypeError(`fetch failed: getaddrinfo ENOTFOUND api.groq.com ${KEY}`);
    });
    const out = await handleTranscribeBody(body(), { fetch, loadKey });
    expect(out).toEqual({
      status: 502,
      body: { error: "Couldn't reach Groq to transcribe. Check your internet connection." },
    });
  });

  it("reports a timeout as one", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("t", "TimeoutError")),
          );
        }),
    );
    const out = await handleTranscribeBody(body(), { fetch, loadKey, timeoutMs: 5 });
    expect(out).toEqual({
      status: 504,
      body: { error: "Groq took too long to transcribe. Try again." },
    });
  });

  it("rejects an unreadable Groq body", async () => {
    const out = await handleTranscribeBody(body(), { fetch: groq(200, { nope: 1 }), loadKey });
    expect(out).toEqual({
      status: 502,
      body: { error: "Groq sent back an unreadable transcript. Try again." },
    });
  });

  it("explains how to add a key, and never calls Groq without one", async () => {
    const fetch = groq(200, { text: "x" });
    const out = await handleTranscribeBody(body(), { fetch, loadKey: async () => null });
    expect(out.status).toBe(400);
    expect(out.body).toEqual({
      error:
        'Dictation needs a Groq API key. Save it in ~/.gg/groq.json as {"apiKey": "gsk_…"} or set GROQ_API_KEY.',
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ["not json", "{"],
    ["an unsupported type", body({ mimeType: "video/quicktime" })],
    ["empty audio", body({ audio: "" })],
    ["non-base64 audio", body({ audio: "not base64!" })],
  ])("refuses %s before calling Groq", async (_label, raw) => {
    const fetch = groq(200, { text: "x" });
    const out = await handleTranscribeBody(raw, { fetch, loadKey });
    expect(out.status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("loadGroqApiKey", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "gg-groq-"));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("prefers ~/.gg/groq.json over GROQ_API_KEY", async () => {
    const file = path.join(dir, "groq.json");
    await fs.writeFile(file, JSON.stringify({ apiKey: " gsk_file " }));
    await expect(loadGroqApiKey(file, { GROQ_API_KEY: "gsk_env" })).resolves.toBe("gsk_file");
  });

  it("falls back to GROQ_API_KEY when the file is missing or has no key", async () => {
    const missing = path.join(dir, "missing.json");
    await expect(loadGroqApiKey(missing, { GROQ_API_KEY: "gsk_env" })).resolves.toBe("gsk_env");
    const empty = path.join(dir, "groq.json");
    await fs.writeFile(empty, JSON.stringify({ apiKey: "" }));
    await expect(loadGroqApiKey(empty, { GROQ_API_KEY: "gsk_env" })).resolves.toBe("gsk_env");
  });

  it("returns null when neither is set", async () => {
    await expect(loadGroqApiKey(path.join(dir, "missing.json"), {})).resolves.toBeNull();
  });
});
