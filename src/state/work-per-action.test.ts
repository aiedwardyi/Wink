import { describe, expect, it } from "vitest";

import { chat as savedChat, row, SIZE } from "../../server/testing/helper-chat";
import { openLiveEvents, type LiveEventSourceLike } from "../lib/live-events";
import { isChatFrame } from "./first-chat-snapshot";
import { initialState, reducer, type AppState, type Bot, type Message } from "./store";

const MISSED = 200;
const chat = (helpers: number) => savedChat(helpers) as Message[];

/** Counts each look at a row's id or parent. */
function countLooks(rows: readonly object[]) {
  const looks = { count: 0 };
  for (const each of rows) for (const key of ["id", "parentId"] as const) {
    const value = Reflect.get(each, key);
    Object.defineProperty(each, key, { enumerable: true, configurable: true, get: () => (looks.count++, value) });
  }
  return looks;
}

function opened(messages: Message[]): AppState {
  const bot: Bot = {
    id: "a", threadId: "thread", name: "a", title: "", description: "", notifications: false, color: "green", unread: false,
    modelSelection: { instanceId: "codex", model: "default" }, messages, activeLeafId: messages.at(-1)!.id, hasMore: false,
  };
  return { ...initialState, bots: [bot], selectedId: bot.id, hydrated: true };
}

type Work = { cold: number; warm: number };

async function versionArrow(helpers: number): Promise<Work> {
  const messages = chat(helpers);
  messages.unshift({ id: "first", parentId: null, at: -1, role: "user", kind: "text", text: "Check" }, { id: "answer", parentId: "first", at: 0, role: "bot", kind: "text", text: "Done" });
  const looks = countLooks(messages);
  let state = opened(messages);
  const next = () => {
    state = reducer(state, { type: "switchBranch", botId: "a", messageId: "first" });
    expect(state.bots[0]!.activeLeafId).toBe("answer");
    looks.count = 0;
    state = reducer(state, { type: "switchBranch", botId: "a", messageId: "r0" });
    expect(state.bots[0]!.activeLeafId).toBe(`r${SIZE - 1}`);
    return looks.count;
  };
  return { cold: next(), warm: next() };
}

async function wake(helpers: number): Promise<Work> {
  const messages = chat(helpers);
  const looks = countLooks(messages);
  let state = opened(messages);
  const source: LiveEventSourceLike = { onopen: null, onerror: null, onmessage: null, close() {} };
  const stop = openLiveEvents({
    onSnapshotRequired: async () => true,
    batchReplayFrom: isChatFrame,
    onFrame: (frame) => {
      const { threadId, message } = frame as typeof frame & { threadId: string; message: Message };
      state = reducer(state, { type: "messageAdded", threadId, message });
    },
  }, { createEventSource: () => source, isOnline: () => true, isVisible: () => true, now: Date.now });
  let seen = 0;
  const catchUp = () => {
    looks.count = 0;
    source.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: true, cursor: `run00000:${seen + MISSED}` }) });
    for (const end = seen + MISSED; seen < end; seen++) {
      source.onmessage!({ data: JSON.stringify({ kind: "message", threadId: "thread", message: row(SIZE + seen, helpers) }), lastEventId: `run00000:${seen + 1}` });
    }
    const { count } = looks;
    expect(state.bots[0]!.messages.map(({ id }) => id)).toEqual(Array.from({ length: SIZE + seen }, (_, i) => `r${i}`));
    expect(state.bots[0]!.activeLeafId).toBe(`r${SIZE + seen - 1}`);
    return count;
  };
  try {
    return { cold: catchUp(), warm: catchUp() };
  } finally {
    stop();
  }
}

// Passes over the whole chat, however many helpers it has.
describe.each<[string, (helpers: number) => Promise<Work>, number]>([
  ["the version arrow", versionArrow, 4],
  ["catching up after sleep", wake, 20],
])("%s", (_, act, passes) => {
  it.each([1, 20, 40])("reads the chat a few times at most with %i helpers, cold and warm", async (helpers) => {
    const { cold, warm } = await act(helpers);
    expect.soft(cold / SIZE, "cold").toBeLessThanOrEqual(passes);
    expect(warm / SIZE, "warm").toBeLessThanOrEqual(passes);
  });
});
