import { expect, it } from "vitest";

import { versionProps } from "../components/ChatBubble";
import { initialState, reducer, visibleMessages, type AppState, type Bot, type Message } from "./store";

const line = (i: number): Message => ({
  id: `line-${i}`, parentId: i ? `line-${i - 1}` : null, at: i, role: "bot", kind: "activity", tool: { name: "Read", ok: true },
});

function opened(size: number): AppState {
  const messages = Array.from({ length: size }, (_, i): Message => {
    const row = line(i);
    if (i % 12 === 0) return { ...row, role: "user", kind: "text", text: "Check this", tool: undefined };
    if (i % 12 === 11) return { ...row, kind: "text", text: "Checked", tool: undefined };
    return row;
  });
  const bot: Bot = {
    id: "a", threadId: "thread", name: "a", title: "", description: "", notifications: false, color: "green", unread: false,
    modelSelection: { instanceId: "codex", model: "default" }, messages, activeLeafId: messages.at(-1)!.id, hasMore: false,
  };
  return { ...initialState, bots: [bot], selectedId: bot.id, hydrated: true };
}

function nextVersion(size: number, measure: boolean) {
  const state = opened(size);
  const bot = state.bots[0];
  for (const row of bot.messages) row.at += 3;
  const first: Message = { ...bot.messages[0], id: "first", sendId: "original", at: 1 };
  const answer: Message = { id: "answer", parentId: first.id, at: 2, role: "bot", kind: "text", text: "Done" };
  bot.messages.unshift(first, answer);
  const prior = reducer(state, { type: "switchBranch", botId: bot.id, messageId: first.id });
  const current = prior.bots[0];
  expect(visibleMessages(current).map(row => row.id)).toEqual([first.id, answer.id]);
  const { nextVersionId } = versionProps(current.messages, first);
  expect(nextVersionId).toBe("line-0");
  let reads = 0;
  if (measure) for (const row of bot.messages) {
    const { parentId } = row;
    Object.defineProperty(row, "parentId", { get: () => (reads++, parentId) });
  }
  const start = performance.now();
  const next = reducer(prior, { type: "switchBranch", botId: bot.id, messageId: nextVersionId! });
  const ms = Math.round(performance.now() - start);
  expect(next.bots[0].activeLeafId).toBe(`line-${size - 1}`);
  return { reads, ms };
}

it("returns to the longer version in a few passes, as the server does", () => {
  const small = nextVersion(1_000, false).ms;
  const large = nextVersion(6_000, false).ms;
  const { reads } = nextVersion(1_000, true);
  expect(reads, JSON.stringify({ small, large, reads })).toBeLessThan(20_000);
});
