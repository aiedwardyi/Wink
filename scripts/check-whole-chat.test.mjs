import { describe, expect, it } from "vitest";
import { checkWholeChat, wholeChatFinds } from "./check-whole-chat.mjs";

const file = "server/fixture.ts";
const check = (source) => wholeChatFinds(file, source);
const find = "const row = store.messagesFor(threadId).find((message) => message.id === id);";

describe("whole chat gate", () => {
  it.each([
    find,
    "const last = store.messagesFor(threadId).at(-1);",
    "const typed = this.activePath(threadId).filter(isTyped).findLast((row) => row.at < at);",
    "const newest = [...store.messagesFor(threadId)].reverse().find((row) => row.card);",
    "if (deps.store.activePath(threadId).some((row) => row.id === id)) wake();",
    "function read() { const rows = store.messagesFor(threadId); if (busy) return; return rows.find((row) => row.mailKey === key); }",
    "function read() { const rows = group ? store.messagesFor(group.threadId) : []; return rows.some((row) => row.id === id); }",
    "const card = askCard(store.messagesFor(threadId), id);",
  ])("rejects a whole chat read for one line: %s", (source) => {
    expect(check(source)).toHaveLength(1);
  });

  it.each([
    "const row = store.row(threadId, id);",
    "const last = store.findLast(threadId, (row) => row.kind === 'text');",
    "const words = store.messagesFor(threadId).map((row) => row.text).join(' ');",
    "for (const row of store.activePath(threadId)) seen.add(row.id);",
    "function read() { const rows = store.messagesFor(threadId); return rows.length; } function other(rows) { return rows.find((row) => row.id === id); }",
  ])("accepts a read by key and a use of every line: %s", (source) => {
    expect(check(source)).toEqual([]);
  });

  it("fails the gate for a new file and for one more in a listed file, naming the way to do it", () => {
    const [error, ...more] = checkWholeChat([file], () => find, {});
    expect(more).toEqual([]);
    expect(error).toContain(`${file}:1: loads a whole chat to find one line`);
    expect(error).toContain("store.row(threadId, id)");
    expect(error).toContain("store.findLast");
    expect(checkWholeChat([file], () => find, { [file]: 1 })).toEqual([]);
    expect(checkWholeChat([file], () => `{ ${find} }\n{ ${find} }`, { [file]: 1 })).toHaveLength(2);
  });

  it("fails the gate when a listed file has fewer than its entry permits", () => {
    expect(checkWholeChat([file], () => "", { [file]: 2 })).toEqual([`${file}: whole-chat-finds.json allows 2 but the file has 0; run node scripts/check-whole-chat.mjs --lower`]);
  });

  it("accepts the repository with only its listed ones", () => {
    expect(checkWholeChat()).toEqual([]);
  });
});
