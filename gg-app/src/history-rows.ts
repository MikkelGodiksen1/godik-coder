import type { HistoryEntry } from "./agent";

// Ken's engine persists rows only his newer UI draws (stop markers, PR cards).
// They carry no text, so the classic UI would show them as empty bubbles.
export function withoutEngineOnlyRows(history: HistoryEntry[]): HistoryEntry[] {
  return history.filter((h) => !h.stopped && !h.prCard);
}
