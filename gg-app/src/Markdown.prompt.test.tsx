// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const { sendPrompt, toast } = vi.hoisted(() => ({ sendPrompt: vi.fn(), toast: vi.fn() }));
vi.mock("./agent", () => ({ openProjectPath: vi.fn(), openUrl: vi.fn(), sendPrompt }));
vi.mock("./toast", () => ({ toast }));

import { Markdown, PromptSendProvider, PromptSentProvider } from "./Markdown";

const PROMPT = "```prompt\nAdd a retry to the upload\n```";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("Ken prompt block", () => {
  it("offers the prompt again when the direct send fails", async () => {
    sendPrompt.mockRejectedValueOnce(new Error("daemon not ready"));
    render(<Markdown>{PROMPT}</Markdown>);
    fireEvent.click(screen.getByRole("button", { name: /send to gc/i }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.any(String), "error"));
    expect(screen.getByRole<HTMLButtonElement>("button", { name: /send to gc/i }).disabled).toBe(
      false,
    );
  });

  it("stays sent when the App handler delivers it", async () => {
    const onSend = vi.fn().mockResolvedValue(true);
    render(
      <PromptSendProvider value={onSend}>
        <Markdown>{PROMPT}</Markdown>
      </PromptSendProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: /send to gc/i }));
    await waitFor(() => expect(onSend).toHaveBeenCalledWith("Add a retry to the upload"));
    // Sent: a status line takes the button's place, so it can't fire twice.
    expect(screen.getByRole("status").textContent).toContain("Sent to GC");
    expect(screen.queryByRole("button", { name: /send to gc/i })).toBeNull();
  });

  it("re-enables the button when the App handler reports a failed send", async () => {
    const onSend = vi.fn().mockResolvedValue(false);
    render(
      <PromptSendProvider value={onSend}>
        <Markdown>{PROMPT}</Markdown>
      </PromptSendProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: /send to gc/i }));
    await waitFor(() =>
      expect(screen.getByRole<HTMLButtonElement>("button", { name: /send to gc/i }).disabled).toBe(
        false,
      ),
    );
  });

  it("shows Sent when the transcript already has this prompt sent (another client)", () => {
    render(
      <PromptSentProvider value={["Add a retry to the upload"]}>
        <Markdown>{PROMPT}</Markdown>
      </PromptSentProvider>,
    );
    // Sent: a status line takes the button's place, so it can't fire again.
    expect(screen.getByRole("status").textContent).toContain("Sent to GC");
    expect(screen.queryByRole("button", { name: /send to gc/i })).toBeNull();
  });

  it("stays Send when only a different prompt was sent", () => {
    render(
      <PromptSentProvider value={["Add a footer"]}>
        <Markdown>{PROMPT}</Markdown>
      </PromptSentProvider>,
    );
    expect(screen.getByRole<HTMLButtonElement>("button", { name: /send to gc/i }).disabled).toBe(
      false,
    );
  });

  it("a failed click never turns a transcript Sent back into Send", async () => {
    const onSend = vi.fn().mockResolvedValue(false);
    const { rerender } = render(
      <PromptSendProvider value={onSend}>
        <PromptSentProvider value={[]}>
          <Markdown>{PROMPT}</Markdown>
        </PromptSentProvider>
      </PromptSendProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: /send to gc/i }));
    // The other client's send lands while this click is still failing.
    rerender(
      <PromptSendProvider value={onSend}>
        <PromptSentProvider value={["Add a retry to the upload"]}>
          <Markdown>{PROMPT}</Markdown>
        </PromptSentProvider>
      </PromptSendProvider>,
    );
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    await Promise.resolve();
    // Sent: a status line takes the button's place, so it can't fire again.
    expect(screen.getByRole("status").textContent).toContain("Sent to GC");
    expect(screen.queryByRole("button", { name: /send to gc/i })).toBeNull();
  });
});
