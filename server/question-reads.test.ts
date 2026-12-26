import { afterEach, expect, it, vi } from "vitest";

import { settledAsk, settledReplayQuestions } from "./ask-user.ts";
import { applySyncedRows } from "./message-db.ts";
import { Store, type Message } from "./store.ts";
import { countRows } from "./testing/count-rows.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const fresh = () => new Store(() => ({ instanceId: "claude", model: "opus" }));
const line = (id: string, parentId: string | null): Message => ({ id, at: 1, role: "bot", kind: "text", text: id, parentId });
const ask = (id: string, parentId: string | null): Message => ({ ...line(id, parentId), kind: "options", text: undefined, card: { title: "Question", subtitle: id, options: ["Yes", "No"], askUser: true, staysOpen: true } });
const reply = (id: string, parentId: string, answersCard?: string): Message => ({ ...line(id, parentId), role: "user", text: "Yes", ...(answersCard && { answersCard }) });

function chain(count: number, rows: Message[] = []): Message[] {
  for (let i = 0; i < count; i++) rows.push(line(`m${i}`, rows.at(-1)?.id ?? null));
  return rows;
}

it("settles a missed question from its own line on, not the whole chat", () => {
  const { threadId } = fresh().createBot({}, { seedMessages: false });
  const rows = chain(6_000);
  rows.push(ask("answered", "m5999"), reply("a1", "answered", "answered"), ask("open", "a1"), line("end", "open"));
  applySyncedRows(threadId, rows);
  const store = fresh();
  const count = countRows();
  // SAFETY: the released signature takes the chat alone.
  const rowsFor = (thread: string, ids?: ReadonlySet<string>) => ids ? store.rowsFrom(thread, ids) : store.messagesFor(thread);
  const frames = ["answered", "open", "gone"].map((cardId) => ({ question: { threadId, cardId } }));
  expect(settledReplayQuestions(frames, rowsFor).get(threadId)).toEqual(new Set(["answered"]));
  expect(count.rows).toBeLessThan(10);
  expect(store.loaded(threadId)).toBe(false);
  store.messagesFor(threadId);
  expect(settledReplayQuestions(frames, rowsFor).get(threadId)).toEqual(new Set(["answered"]));
});

it("answers a question without indexing every line of a chat with versions", () => {
  const rows = chain(20_000);
  rows.push(ask("card", "m19999"), reply("typed", "card"), line("after", "typed"), ask("other", "m10"), reply("elsewhere", "other", "other"));
  const path = rows.slice(0, 20_003);
  // two PCs' lines: one block stored after the lines below it
  const stored = [...rows.slice(10_000), ...rows.slice(0, 10_000)];
  let entries = 0;
  const { set } = Map.prototype;
  const { add } = Set.prototype;
  vi.spyOn(Map.prototype, "set").mockImplementation(function (this: Map<unknown, unknown>, key, value) {
    entries++;
    return set.call(this, key, value);
  });
  vi.spyOn(Set.prototype, "add").mockImplementation(function (this: Set<unknown>, value) {
    entries++;
    return add.call(this, value);
  });
  const settled = settledAsk(stored, "card", path);
  const whole = settledAsk(stored, "other");
  vi.restoreAllMocks();
  expect(settled?.message.card?.answered).toBe("Yes");
  expect(whole?.answer?.id).toBe("elsewhere");
  expect(entries).toBeLessThan(500);
});
