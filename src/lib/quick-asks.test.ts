import { describe, expect, it } from "vitest";

import type { Message } from "@/state/store";
import { quickAskQuotes } from "./quick-asks";

const text = (id: string, role: "user" | "bot" = "bot"): Message => ({ id, at: 1, role, kind: "text", text: id });
const answer = (id: string, askId: string): Message => ({ ...text(id), quick: { state: "answer", askId } } as Message);

describe("quick answer quotes", () => {
  it("quotes an ask only when it is not the text row right above the answer", () => {
    const rows = [text("ask1", "user"), answer("a1", "ask1"), text("ask2", "user"), text("other"), answer("a2", "ask2"), answer("a3", "gone")];
    const quotes = quickAskQuotes(rows);
    expect([...quotes].map(([id, ask]) => [id, ask.id])).toEqual([["a2", "ask2"]]);
  });

  it("reads each row a bounded number of times, however many answers a long chat holds", () => {
    // Wink on the 5090: 400k rows, 1,567 quick answers; every new row reran a scan of the whole chat per answer (8 s a frame)
    let reads = 0;
    const counted = (message: Message): Message => {
      const { id, ...rest } = message;
      return Object.defineProperty({ ...rest } as Message, "id", { get: () => { reads++; return id; }, enumerable: true });
    };
    const rows: Message[] = [];
    for (let turn = 0; turn < 2_000; turn++) {
      rows.push(counted(text(`ask${turn}`, "user")));
      for (let step = 0; step < 8; step++) rows.push(counted({ id: `s${turn}.${step}`, at: 1, role: "bot", kind: "activity" } as Message));
      rows.push(counted(text(`r${turn}`)));
      rows.push(counted(answer(`a${turn}`, `ask${turn}`)));
    }
    const quotes = quickAskQuotes(rows);
    expect(quotes.size).toBe(2_000);
    expect(reads).toBeLessThan(rows.length * 4);
  });
});
