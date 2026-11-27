// Push-to-dictate in the composer (macOS only): physical Ctrl+Z starts and
// stops recording, Esc cancels. Cmd+Z stays undo; on Windows/Linux Ctrl+Z is
// undo, so nothing is bound there.

export type DictationPhase = "idle" | "recording" | "transcribing";
export type DictationAction = "start" | "stop" | "cancel";

/** The key fields the binding reads (a KeyboardEvent satisfies this). */
export interface DictationKey {
  key: string;
  code: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  repeat: boolean;
  isComposing: boolean;
}

/** Recordings above this are refused before upload (the sidecar caps bodies at 10 MB of base64). */
export const DICTATION_MAX_BYTES = 7 * 1024 * 1024;

/** Recorder formats to try, best first. WKWebView records webm/opus on recent macOS, mp4/AAC before that. */
export const DICTATION_MIME_TYPES = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"] as const;

/** What a keystroke does to dictation, or null when it isn't ours. */
export function dictationKeyAction(
  e: DictationKey,
  phase: DictationPhase,
  isMac: boolean,
): DictationAction | null {
  if (!isMac || e.isComposing) return null;
  // `code` is the physical key, so Ctrl+Z works on any keyboard layout.
  if (e.code === "KeyZ" && e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
    if (e.repeat) return null;
    if (phase === "idle") return "start";
    if (phase === "recording") return "stop";
    return null;
  }
  if (e.key === "Escape" && phase !== "idle") return "cancel";
  return null;
}

/**
 * Put `text` into `value` over the selection [start, end), adding a space on
 * either side where it would otherwise run into a word. Returns the new value
 * and the caret just after the inserted text.
 */
export function insertTranscript(
  value: string,
  start: number,
  end: number,
  text: string,
): { value: string; caret: number } {
  const from = Math.max(0, Math.min(start, value.length));
  const to = Math.max(from, Math.min(end, value.length));
  const before = value.slice(0, from);
  const after = value.slice(to);
  const lead = before.length > 0 && !/\s$/.test(before) ? " " : "";
  const trail = after.length > 0 && !/^[\s.,!?;:)]/.test(after) ? " " : "";
  const inserted = `${lead}${text}${trail}`;
  return { value: `${before}${inserted}${after}`, caret: from + lead.length + text.length };
}

/** The first recorder format this webview supports, or "" to let it choose. */
export function pickRecorderMimeType(isTypeSupported: (type: string) => boolean): string {
  return DICTATION_MIME_TYPES.find((type) => isTypeSupported(type)) ?? "";
}

/** The toast for a getUserMedia failure. */
export function microphoneErrorMessage(err: unknown, appName: string): string {
  const name = err instanceof DOMException || err instanceof Error ? err.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") {
    return `Microphone access is off for ${appName}. Turn it on in System Settings → Privacy & Security → Microphone.`;
  }
  if (name === "NotFoundError" || name === "OverconstrainedError") {
    return "No microphone found. Connect one and try again.";
  }
  return "Couldn't start the microphone. Try again.";
}
