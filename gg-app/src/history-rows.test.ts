import { describe, expect, it } from "vitest";
import type { HistoryEntry } from "./agent";
import { withoutEngineOnlyRows } from "./history-rows";

describe("withoutEngineOnlyRows", () => {
  it("drops stop markers and PR cards, keeps every other row", () => {
    const history: HistoryEntry[] = [
      { role: "user", text: "fix it" },
      { role: "assistant", text: "", stopped: { source: "button" } },
      { role: "assistant", text: "", prCard: { number: 7 } },
      { role: "assistant", text: "", checkoutNotice: "Reopened on main" },
      { role: "assistant", text: "done" },
    ];
    expect(withoutEngineOnlyRows(history).map((h) => h.text || h.checkoutNotice)).toEqual([
      "fix it",
      "Reopened on main",
      "done",
    ]);
  });
});
