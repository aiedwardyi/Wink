import { describe, expect, it } from "vitest";

import { chat as savedChat, row, SIZE } from "../../server/testing/helper-chat";
import { openLiveEvents, type LiveEventSourceLike } from "../lib/live-events";
import { isChatFrame } from "./first-chat-snapshot";
import { initialState, reducer, visibleMessages, type AppState, type Bot, type Message } from "./store";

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

it("extends a chat left open for 30,000 lines without reading the old path again", () => {
  const messages = Array.from({ length: 30_000 }, (_, i) => row(i, 1) as Message);
  const looks = countLooks(messages);
  let state = opened(messages);
  const add = (i: number) => {
    state = reducer(state, { type: "messageAdded", threadId: "thread", message: row(i, 1) as Message });
    return visibleMessages(state.bots[0]!);
  };
  const first = add(messages.length);
  looks.count = 0;
  const next = add(messages.length + 1);
  expect(looks.count).toBeLessThan(10);
  expect(first).toHaveLength(messages.length + 1);
  expect(next).toHaveLength(messages.length + 2);
  expect(next.at(-1)?.id).toBe("r30001");
});

it("extends only the chosen branch and walks a new branch from its own parent", () => {
  const [a, b, c] = chat(1);
  let state = opened([a!, { ...b!, id: "other" }, b!]);
  const first = visibleMessages(state.bots[0]!);
  const add = (message: Message) => {
    state = reducer(state, { type: "messageAdded", threadId: "thread", message });
    return visibleMessages(state.bots[0]!).map((each) => each.id);
  };
  expect(add(c!)).toEqual(["r0", "r1", "r2"]);
  expect(add({ ...c!, id: "last", parentId: "other" })).toEqual(["r0", "other", "last"]);
  expect(first.map((each) => each.id)).toEqual(["r0", "r1"]);
  expect(state.bots[0]!.messages).toHaveLength(5);
});

it("checks a new room line and its replay without asking every older line for its id", () => {
  const messages = chat(1);
  const looks = countLooks(messages);
  let state: AppState = { ...initialState, groups: [{
    id: "g", threadId: "room", name: "room", memberIds: [], defaultResponder: { kind: "everyone" }, bulletin: "", unread: false, createdAt: 1, messages,
  }] };
  const add = (i: number) => reducer(state, { type: "messageAdded", threadId: "room", message: row(i, 1) as Message });
  state = add(SIZE);
  looks.count = 0;
  state = add(SIZE + 1);
  expect(add(SIZE + 1)).toBe(state);
  expect(looks.count).toBeLessThan(10);
  expect(state.groups[0]!.messages).toHaveLength(SIZE + 2);
});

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
