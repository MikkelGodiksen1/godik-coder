import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { transcribeDictation } from "./agent";
import { APP_NAME } from "./brand";
import {
  DICTATION_MAX_BYTES,
  dictationKeyAction,
  insertTranscript,
  microphoneErrorMessage,
  pickRecorderMimeType,
  type DictationPhase,
} from "./dictation";
import { toast } from "./toast";

/** One live recording. `stop` resolves with the audio; `cancel` discards it. */
export interface DictationRecorder {
  stop: () => Promise<Blob>;
  cancel: () => void;
}

export interface Dictation {
  phase: DictationPhase;
  /** Stop and transcribe (the indicator's click; Ctrl+Z does the same). */
  stop: () => void;
  cancel: () => void;
}

export interface UseDictationOptions {
  /** macOS only: on Windows/Linux Ctrl+Z is undo. */
  enabled: boolean;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  /** The composer's new text and caret. Dictation never sends. */
  onInsert: (value: string, caret: number) => void;
  transcribe?: (audio: string, mimeType: string) => Promise<string>;
  startRecorder?: () => Promise<DictationRecorder>;
}

/** Record from the default microphone with MediaRecorder. */
export async function startMediaRecorder(): Promise<DictationRecorder> {
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
    throw new DOMException("Recording isn't available here.", "NotSupportedError");
  }
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  const release = (): void => {
    for (const track of stream.getTracks()) track.stop();
  };
  const mimeType = pickRecorderMimeType((type) => MediaRecorder.isTypeSupported(type));
  let recorder: MediaRecorder;
  try {
    recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
  } catch (err) {
    release();
    throw err;
  }
  const chunks: Blob[] = [];
  recorder.ondataavailable = (e) => {
    if (e.data.size > 0) chunks.push(e.data);
  };
  recorder.start();
  const audio = (): Blob =>
    new Blob(chunks, { type: recorder.mimeType || mimeType || "audio/webm" });
  return {
    stop: () =>
      new Promise<Blob>((resolve, reject) => {
        recorder.onstop = () => {
          release();
          resolve(audio());
        };
        recorder.onerror = () => {
          release();
          reject(new Error("Recording failed. Try again."));
        };
        if (recorder.state === "inactive") {
          release();
          resolve(audio());
        } else {
          recorder.stop();
        }
      }),
    cancel: () => {
      recorder.onstop = null;
      if (recorder.state !== "inactive") recorder.stop();
      release();
    },
  };
}

export async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function failureMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === "string" && err) return err;
  return "Transcription failed. Try again.";
}

/**
 * Push-to-dictate for the composer: Ctrl+Z (physical, macOS only) starts
 * recording, Ctrl+Z again transcribes and inserts the text at the cursor,
 * Esc cancels. Nothing is ever sent.
 */
export function useDictation(options: UseDictationOptions): Dictation {
  const [phase, setPhase] = useState<DictationPhase>("idle");
  const phaseRef = useRef<DictationPhase>("idle");
  const recorderRef = useRef<Promise<DictationRecorder> | null>(null);
  // Bumped by every start and cancel; a stale run's late result is dropped.
  const runRef = useRef(0);
  const optionsRef = useRef(options);
  useLayoutEffect(() => {
    optionsRef.current = options;
  });

  const go = useCallback((next: DictationPhase) => {
    phaseRef.current = next;
    setPhase(next);
  }, []);

  const insert = useCallback((text: string) => {
    const { inputRef, onInsert } = optionsRef.current;
    const el = inputRef.current;
    if (!el) return;
    const at = insertTranscript(
      el.value,
      el.selectionStart ?? el.value.length,
      el.selectionEnd ?? el.value.length,
      text,
    );
    onInsert(at.value, at.caret);
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(at.caret, at.caret);
    });
  }, []);

  const start = useCallback(() => {
    const run = ++runRef.current;
    go("recording");
    const pending = (optionsRef.current.startRecorder ?? startMediaRecorder)();
    recorderRef.current = pending;
    // Releasing a cancelled recorder is cancel()'s job; this only reports a failed start.
    pending.catch((err: unknown) => {
      // A stop already waiting on this start reports the failure itself.
      if (run !== runRef.current || recorderRef.current !== pending) return;
      recorderRef.current = null;
      go("idle");
      toast(microphoneErrorMessage(err, APP_NAME), "error");
    });
  }, [go]);

  const cancel = useCallback(() => {
    runRef.current++;
    const pending = recorderRef.current;
    recorderRef.current = null;
    pending?.then(
      (recorder) => recorder.cancel(),
      () => {},
    );
    go("idle");
  }, [go]);

  const stop = useCallback(async () => {
    const pending = recorderRef.current;
    recorderRef.current = null;
    const run = runRef.current;
    if (!pending || phaseRef.current !== "recording") return;
    go("transcribing");
    let recorder: DictationRecorder;
    try {
      recorder = await pending;
    } catch (err) {
      if (run !== runRef.current) return;
      go("idle");
      toast(microphoneErrorMessage(err, APP_NAME), "error");
      return;
    }
    try {
      const blob = await recorder.stop();
      if (run !== runRef.current) return;
      if (blob.size === 0) throw new Error("Nothing was recorded. Try again.");
      if (blob.size > DICTATION_MAX_BYTES) {
        throw new Error("That recording is too long to transcribe. Try a shorter one.");
      }
      const transcribe = optionsRef.current.transcribe ?? transcribeDictation;
      const text = (await transcribe(await blobToBase64(blob), blob.type || "audio/webm")).trim();
      if (run !== runRef.current) return;
      go("idle");
      if (!text) {
        toast("Didn't catch any speech. Try again.", "info");
        return;
      }
      insert(text);
    } catch (err) {
      if (run !== runRef.current) return;
      go("idle");
      toast(failureMessage(err), "error");
    }
  }, [go, insert]);

  const enabled = options.enabled;
  useEffect(() => {
    if (!enabled) return;
    // Capture on window runs before the composer's own keys, so Esc here
    // cancels dictation instead of the agent's run.
    const onKey = (e: KeyboardEvent): void => {
      const action = dictationKeyAction(e, phaseRef.current, true);
      if (!action) return;
      if (action === "start" && !optionsRef.current.inputRef.current) return;
      e.preventDefault();
      e.stopPropagation();
      if (action === "start") start();
      else if (action === "stop") void stop();
      else cancel();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [enabled, start, stop, cancel]);

  // Release the microphone if the composer's owner goes away mid-recording.
  useEffect(() => cancel, [cancel]);

  return {
    phase,
    stop: useCallback(() => void stop(), [stop]),
    cancel,
  };
}
