// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./agent", () => ({ transcribeDictation: vi.fn(), sendPrompt: vi.fn() }));
vi.mock("./toast", () => ({ toast: vi.fn() }));

import { sendPrompt, transcribeDictation } from "./agent";
import { toast } from "./toast";
import { useDictation, type DictationRecorder } from "./useDictation";

function fakeRecorder(audio = "hello audio", type = "audio/webm;codecs=opus") {
  const recorder = {
    stop: vi.fn(async () => new Blob([audio], { type })),
    cancel: vi.fn<() => void>(),
  } satisfies DictationRecorder;
  return recorder;
}

function press(init: KeyboardEventInit, target: EventTarget = textarea): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}
function dispatch(init: KeyboardEventInit, target: EventTarget = textarea): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}
const ctrlZ = { key: "z", code: "KeyZ", ctrlKey: true };
const cmdZ = { key: "z", code: "KeyZ", metaKey: true };
const escape = { key: "Escape", code: "Escape" };

let textarea: HTMLTextAreaElement;
let composerKeys: ReturnType<typeof vi.fn<(e: KeyboardEvent) => void>>;

beforeEach(() => {
  vi.mocked(transcribeDictation).mockReset();
  vi.mocked(sendPrompt).mockReset();
  vi.mocked(toast).mockReset();
  textarea = document.body.appendChild(document.createElement("textarea"));
  textarea.value = "fix  please";
  textarea.setSelectionRange(4, 4);
  // Stands in for the composer's own onKeyDown (Enter sends, Esc cancels the run).
  composerKeys = vi.fn<(e: KeyboardEvent) => void>();
  textarea.addEventListener("keydown", composerKeys);
});

afterEach(() => {
  document.body.innerHTML = "";
});

function setup(opts: { enabled?: boolean; withInput?: boolean } = {}) {
  const recorder = fakeRecorder();
  const startRecorder = vi.fn(async () => recorder);
  const onInsert = vi.fn((value: string) => {
    textarea.value = value;
  });
  const inputRef = { current: opts.withInput === false ? null : textarea };
  const hook = renderHook(() =>
    useDictation({ enabled: opts.enabled ?? true, inputRef, onInsert, startRecorder }),
  );
  return { hook, recorder, startRecorder, onInsert };
}

describe("useDictation", () => {
  it("Ctrl+Z records, Ctrl+Z again transcribes and inserts at the cursor without sending", async () => {
    vi.mocked(transcribeDictation).mockResolvedValue(" the login bug ");
    const { hook, onInsert, startRecorder } = setup();

    const first = press(ctrlZ);
    expect(first.defaultPrevented).toBe(true);
    expect(startRecorder).toHaveBeenCalledTimes(1);
    expect(hook.result.current.phase).toBe("recording");

    await act(async () => {
      dispatch(ctrlZ);
    });

    expect(transcribeDictation).toHaveBeenCalledWith(btoa("hello audio"), "audio/webm;codecs=opus");
    expect(onInsert).toHaveBeenCalledWith("fix the login bug please", 17);
    expect(hook.result.current.phase).toBe("idle");
    expect(sendPrompt).not.toHaveBeenCalled();
    expect(composerKeys).not.toHaveBeenCalled();
  });

  it("leaves Cmd+Z to undo", () => {
    const { startRecorder } = setup();
    const event = press(cmdZ);
    expect(event.defaultPrevented).toBe(false);
    expect(startRecorder).not.toHaveBeenCalled();
    expect(composerKeys).toHaveBeenCalledTimes(1);
  });

  it("binds nothing off macOS, so Ctrl+Z stays undo there", () => {
    const { startRecorder, hook } = setup({ enabled: false });
    const event = press(ctrlZ);
    expect(event.defaultPrevented).toBe(false);
    expect(startRecorder).not.toHaveBeenCalled();
    expect(hook.result.current.phase).toBe("idle");
  });

  it("Esc cancels the recording without transcribing, and doesn't reach the composer's Esc", async () => {
    const { hook, recorder, onInsert } = setup();
    press(ctrlZ);

    await act(async () => {
      const event = dispatch(escape);
      expect(event.defaultPrevented).toBe(true);
    });

    expect(hook.result.current.phase).toBe("idle");
    expect(recorder.cancel).toHaveBeenCalledTimes(1);
    expect(recorder.stop).not.toHaveBeenCalled();
    expect(transcribeDictation).not.toHaveBeenCalled();
    expect(onInsert).not.toHaveBeenCalled();
    expect(composerKeys).not.toHaveBeenCalled();
  });

  it("Esc while transcribing drops the late transcript", async () => {
    let finish: (text: string) => void = () => {};
    vi.mocked(transcribeDictation).mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const { hook, onInsert } = setup();
    press(ctrlZ);
    await act(async () => {
      dispatch(ctrlZ);
    });
    expect(hook.result.current.phase).toBe("transcribing");

    await act(async () => {
      dispatch(escape);
      finish("too late");
    });

    expect(hook.result.current.phase).toBe("idle");
    expect(onInsert).not.toHaveBeenCalled();
  });

  it("passes Esc through when nothing is being dictated", () => {
    setup();
    const event = press(escape);
    expect(event.defaultPrevented).toBe(false);
    expect(composerKeys).toHaveBeenCalledTimes(1);
  });

  it("doesn't start without a composer on screen", () => {
    const { startRecorder } = setup({ withInput: false });
    const event = press(ctrlZ, document.body);
    expect(event.defaultPrevented).toBe(false);
    expect(startRecorder).not.toHaveBeenCalled();
  });

  it("shows the sidecar's message when transcription fails and keeps the draft", async () => {
    vi.mocked(transcribeDictation).mockRejectedValue(
      "Groq's rate limit was reached. Wait a moment and try dictating again.",
    );
    const { hook, onInsert } = setup();
    press(ctrlZ);
    await act(async () => {
      dispatch(ctrlZ);
    });

    expect(toast).toHaveBeenCalledWith(
      "Groq's rate limit was reached. Wait a moment and try dictating again.",
      "error",
    );
    expect(onInsert).not.toHaveBeenCalled();
    expect(textarea.value).toBe("fix  please");
    expect(hook.result.current.phase).toBe("idle");
  });

  it("explains a denied microphone", async () => {
    const startRecorder = vi.fn(async () => {
      throw new DOMException("denied", "NotAllowedError");
    });
    const hook = renderHook(() =>
      useDictation({
        enabled: true,
        inputRef: { current: textarea },
        onInsert: vi.fn(),
        startRecorder,
      }),
    );
    await act(async () => {
      dispatch(ctrlZ);
    });
    expect(hook.result.current.phase).toBe("idle");
    expect(vi.mocked(toast).mock.calls[0]?.[0]).toMatch(/^Microphone access is off for /);
  });

  it("releases the microphone when unmounted mid-recording", async () => {
    const { hook, recorder } = setup();
    press(ctrlZ);
    await act(async () => {
      hook.unmount();
    });
    expect(recorder.cancel).toHaveBeenCalledTimes(1);
  });
});
