import fs from "node:fs/promises";
import path from "node:path";
import { getAppPaths } from "../config.js";
import { log } from "./logger.js";

// Push-to-dictate in the app composer: the webview records, the sidecar sends
// the audio to Groq's Whisper. The Groq key never leaves this process.

export const GROQ_TRANSCRIPTIONS_URL = "https://api.groq.com/openai/v1/audio/transcriptions";
export const DICTATION_MODEL = "whisper-large-v3-turbo";
const DEFAULT_TIMEOUT_MS = 60_000;

/** Container types MediaRecorder produces that Groq accepts, with the file extension Groq expects. */
const AUDIO_EXTENSIONS: Readonly<Record<string, string>> = {
  "audio/webm": "webm",
  "audio/mp4": "mp4",
  "audio/x-m4a": "m4a",
  "audio/ogg": "ogg",
  "audio/wav": "wav",
  "audio/mpeg": "mp3",
};

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

export const NO_KEY_MESSAGE =
  'Dictation needs a Groq API key. Save it in ~/.gg/groq.json as {"apiKey": "gsk_…"} or set GROQ_API_KEY.';

export type TranscribeResult =
  { ok: true; text: string } | { ok: false; status: number; error: string };

export interface TranscribeDeps {
  fetch?: typeof fetch;
  loadKey?: () => Promise<string | null>;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** The Groq key: `~/.gg/groq.json` (`{ "apiKey": "…" }`) first, then `GROQ_API_KEY`. */
export async function loadGroqApiKey(
  file: string = path.join(getAppPaths().agentDir, "groq.json"),
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  try {
    const data: unknown = JSON.parse(await fs.readFile(file, "utf-8"));
    if (data && typeof data === "object" && "apiKey" in data) {
      const key = typeof data.apiKey === "string" ? data.apiKey.trim() : "";
      if (key) return key;
    }
  } catch {
    // Missing or unreadable file: fall back to the environment.
  }
  const fromEnv = env.GROQ_API_KEY?.trim();
  return fromEnv ? fromEnv : null;
}

/** The user-facing message for a failed Groq call. Never echoes the provider's own text. */
export function formatGroqError(status: number): string {
  if (status === 401 || status === 403) {
    return "Groq rejected the dictation API key. Update it in ~/.gg/groq.json or GROQ_API_KEY.";
  }
  if (status === 413) return "The recording is too long for Groq to transcribe. Try a shorter one.";
  if (status === 429)
    return "Groq's rate limit was reached. Wait a moment and try dictating again.";
  if (status === 400 || status === 415 || status === 422) {
    return "Groq couldn't read the recording. Try recording again.";
  }
  if (status >= 500) {
    return `Groq's transcription service is having trouble (HTTP ${status}). Try again in a moment.`;
  }
  return `Transcription failed (Groq HTTP ${status}). Try again.`;
}

function baseMimeType(mimeType: string): string {
  return mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
}

const DAMAGED = "The recording was empty or damaged. Try again.";

/** Transcribe one recording. Language is auto-detected (mixed Danish/English works). */
export async function transcribeDictation(
  input: { audio: unknown; mimeType: unknown },
  deps: TranscribeDeps = {},
): Promise<TranscribeResult> {
  const { audio, mimeType } = input;
  const type = typeof mimeType === "string" ? baseMimeType(mimeType) : "";
  const extension = AUDIO_EXTENSIONS[type];
  if (!extension) return { ok: false, status: 400, error: "Unsupported recording format." };
  if (typeof audio !== "string" || !BASE64.test(audio)) {
    return { ok: false, status: 400, error: DAMAGED };
  }
  const bytes = Buffer.from(audio, "base64");
  if (bytes.length === 0) return { ok: false, status: 400, error: DAMAGED };

  const key = await (deps.loadKey ?? loadGroqApiKey)();
  if (!key) return { ok: false, status: 400, error: NO_KEY_MESSAGE };

  const form = new FormData();
  form.append("file", new Blob([bytes], { type }), `dictation.${extension}`);
  form.append("model", DICTATION_MODEL);
  form.append("response_format", "json");
  form.append("temperature", "0");

  const timeout = AbortSignal.timeout(deps.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const signal = deps.signal ? AbortSignal.any([deps.signal, timeout]) : timeout;
  let res: Response;
  try {
    res = await (deps.fetch ?? fetch)(GROQ_TRANSCRIPTIONS_URL, {
      method: "POST",
      headers: { authorization: `Bearer ${key}` },
      body: form,
      signal,
    });
  } catch (err) {
    if (deps.signal?.aborted) return { ok: false, status: 499, error: "Dictation was cancelled." };
    if (timeout.aborted) {
      return { ok: false, status: 504, error: "Groq took too long to transcribe. Try again." };
    }
    log("WARN", "dictation", "groq request failed", {
      reason: err instanceof Error ? err.name : "unknown",
    });
    return {
      ok: false,
      status: 502,
      error: "Couldn't reach Groq to transcribe. Check your internet connection.",
    };
  }

  if (!res.ok) {
    log("WARN", "dictation", "groq transcription rejected", { status: res.status });
    return { ok: false, status: 502, error: formatGroqError(res.status) };
  }
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    // Handled as an unreadable transcript below.
  }
  if (!data || typeof data !== "object" || !("text" in data) || typeof data.text !== "string") {
    log("WARN", "dictation", "groq returned an unexpected body", { status: res.status });
    return { ok: false, status: 502, error: "Groq sent back an unreadable transcript. Try again." };
  }
  return { ok: true, text: data.text.trim() };
}
