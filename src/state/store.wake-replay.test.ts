import { expect, it } from "vitest";

import { openLiveEvents, type LiveEventSourceLike } from "../lib/live-events";
import { isChatFrame } from "./first-chat-snapshot";
import { initialState, reducer, type AppState, type Bot, type Message } from "./store";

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

function wake(size: number, count: number, together: boolean, measure = false) {
  const source: LiveEventSourceLike = { onopen: null, onerror: null, onmessage: null, close() {} };
  let state = opened(size);
  let reads = 0;
  if (measure) for (const row of state.bots[0].messages) {
    const { id } = row;
    Object.defineProperty(row, "id", { get: () => (reads++, id) });
  }
  let ready = false;
  const detach = openLiveEvents({
    onSnapshotRequired: async () => true,
    batchReplayFrom: together ? isChatFrame : undefined,
    onCurrent: current => { ready = current; },
    onFrame(frame) {
      const { threadId, message } = frame as typeof frame & { threadId: string; message: Message };
      state = reducer(state, { type: "messageAdded", threadId, message });
    },
  }, { createEventSource: () => source, isOnline: () => true, isVisible: () => true, now: Date.now });
  let longest = 0;
  try {
    source.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: true, cursor: `run00000:${count}` }) });
    for (let i = 0; i < count; i++) {
      const data = JSON.stringify({ kind: "message", threadId: "thread", message: line(size + i) });
      const start = performance.now();
      source.onmessage!({ data, lastEventId: `run00000:${i + 1}` });
      longest = Math.max(longest, performance.now() - start);
    }
    expect(ready).toBe(true);
    expect(state.bots[0].messages.slice(size).map(row => row.id)).toEqual(Array.from({ length: count }, (_, i) => line(size + i).id));
    expect(state.bots[0].activeLeafId).toBe(line(size + count - 1).id);
    return { ms: Math.round(longest * 10) / 10, reads };
  } finally {
    detach();
  }
}

it("keeps the longest replay callback under 100 ms with 200 missed tool rows", () => {
  const short = wake(50, 200, true).ms;
  const separate = wake(5_000, 200, false).ms;
  const together = wake(5_000, 200, true).ms;
  const { reads } = wake(1_000, 200, true, true);
  const evidence = JSON.stringify({ short, separate, together, reads });
  expect.soft(together, evidence).toBeLessThan(100);
  expect(reads, evidence).toBeLessThan(20_000);
});
