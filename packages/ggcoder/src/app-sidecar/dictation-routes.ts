import type http from "node:http";
import {
  transcribeDictation,
  type TranscribeDeps,
} from "@kenkaiiii/gg-engine/internal/core/dictation.js";
import { json, readBody } from "./http.js";

export interface DictationResponse {
  status: number;
  body: { text: string } | { error: string };
}

/** POST /dictation/transcribe body → response, without the HTTP plumbing. */
export async function handleTranscribeBody(
  raw: string,
  deps: TranscribeDeps = {},
): Promise<DictationResponse> {
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return { status: 400, body: { error: "invalid JSON body" } };
  }
  if (!body || typeof body !== "object") {
    return { status: 400, body: { error: "invalid JSON body" } };
  }
  const { audio, mimeType } = body as { audio?: unknown; mimeType?: unknown };
  const result = await transcribeDictation({ audio, mimeType }, deps);
  return result.ok
    ? { status: 200, body: { text: result.text } }
    : { status: result.status, body: { error: result.error } };
}

export function handleDictationRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: string,
  method: string,
): boolean {
  if (method !== "POST" || url !== "/dictation/transcribe") return false;
  void readBody(req, res).then(async (raw) => {
    if (raw === null) return;
    // Stop the upload to Groq once the caller has gone away.
    const abort = new AbortController();
    const onClose = (): void => {
      if (!res.writableEnded) abort.abort();
    };
    res.on("close", onClose);
    const out = await handleTranscribeBody(raw, { signal: abort.signal });
    res.off("close", onClose);
    if (!res.destroyed) json(res, out.status, out.body);
  });
  return true;
}
