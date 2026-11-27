import { describe, expect, it } from "vitest";
import {
  dictationKeyAction,
  insertTranscript,
  microphoneErrorMessage,
  pickRecorderMimeType,
  type DictationKey,
} from "./dictation";

const key = (over: Partial<DictationKey> = {}): DictationKey => ({
  key: "z",
  code: "KeyZ",
  ctrlKey: true,
  metaKey: false,
  altKey: false,
  shiftKey: false,
  repeat: false,
  isComposing: false,
  ...over,
});
const esc = key({ key: "Escape", code: "Escape", ctrlKey: false });

describe("dictationKeyAction", () => {
  it("Ctrl+Z starts recording, and stops it the second time", () => {
    expect(dictationKeyAction(key(), "idle", true)).toBe("start");
    expect(dictationKeyAction(key(), "recording", true)).toBe("stop");
    expect(dictationKeyAction(key(), "transcribing", true)).toBeNull();
  });

  it("leaves Cmd+Z (undo) and Ctrl+Shift/Alt+Z alone", () => {
    expect(dictationKeyAction(key({ ctrlKey: false, metaKey: true }), "idle", true)).toBeNull();
    expect(dictationKeyAction(key({ metaKey: true }), "idle", true)).toBeNull();
    expect(dictationKeyAction(key({ shiftKey: true }), "idle", true)).toBeNull();
    expect(dictationKeyAction(key({ altKey: true }), "idle", true)).toBeNull();
  });

  it("follows the physical key, whatever letter the layout puts there", () => {
    expect(dictationKeyAction(key({ key: "y" }), "idle", true)).toBe("start");
    expect(dictationKeyAction(key({ key: "z", code: "KeyY" }), "idle", true)).toBeNull();
  });

  it("isn't bound on Windows or Linux, where Ctrl+Z is undo", () => {
    expect(dictationKeyAction(key(), "idle", false)).toBeNull();
    expect(dictationKeyAction(esc, "recording", false)).toBeNull();
  });

  it("Esc cancels a recording or a transcription, and is left alone otherwise", () => {
    expect(dictationKeyAction(esc, "recording", true)).toBe("cancel");
    expect(dictationKeyAction(esc, "transcribing", true)).toBe("cancel");
    expect(dictationKeyAction(esc, "idle", true)).toBeNull();
  });

  it("ignores key repeat and IME composition", () => {
    expect(dictationKeyAction(key({ repeat: true }), "recording", true)).toBeNull();
    expect(dictationKeyAction(key({ isComposing: true }), "idle", true)).toBeNull();
  });
});

describe("insertTranscript", () => {
  it("inserts at the cursor with a space on each side where needed", () => {
    expect(insertTranscript("fix thebug", 4, 4, "the login")).toEqual({
      value: "fix the login thebug",
      caret: 13,
    });
  });

  it("replaces a selection", () => {
    expect(insertTranscript("fix X now", 4, 5, "the build")).toEqual({
      value: "fix the build now",
      caret: 13,
    });
  });

  it("adds no space at the edges or before punctuation", () => {
    expect(insertTranscript("", 0, 0, "Hej")).toEqual({ value: "Hej", caret: 3 });
    expect(insertTranscript("Hej .", 4, 4, "med dig")).toEqual({
      value: "Hej med dig.",
      caret: 11,
    });
  });

  it("clamps a stale cursor to the text", () => {
    expect(insertTranscript("abc", 10, 12, "d")).toEqual({ value: "abc d", caret: 5 });
  });
});

describe("pickRecorderMimeType", () => {
  it("prefers webm/opus, then mp4, then lets the webview choose", () => {
    expect(pickRecorderMimeType(() => true)).toBe("audio/webm;codecs=opus");
    expect(pickRecorderMimeType((t) => t === "audio/mp4")).toBe("audio/mp4");
    expect(pickRecorderMimeType(() => false)).toBe("");
  });
});

describe("microphoneErrorMessage", () => {
  it("explains a denied permission with the app's name", () => {
    expect(microphoneErrorMessage(new DOMException("no", "NotAllowedError"), "APP")).toBe(
      "Microphone access is off for APP. Turn it on in System Settings → Privacy & Security → Microphone.",
    );
    expect(microphoneErrorMessage(new DOMException("no", "NotFoundError"), "APP")).toBe(
      "No microphone found. Connect one and try again.",
    );
    expect(microphoneErrorMessage(new Error("boom"), "APP")).toBe(
      "Couldn't start the microphone. Try again.",
    );
  });
});
