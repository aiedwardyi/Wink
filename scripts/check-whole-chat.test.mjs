import { describe, expect, it } from "vitest";
import { checkWholeChat, wholeChatFinds } from "./check-whole-chat.mjs";

const file = "server/fixture.ts";
const check = (source) => wholeChatFinds(file, source);
const find = "const row = store.messagesFor(threadId).find((message) => message.id === id);";

describe("whole chat gate", () => {
  it.each([
    "json(res, 200, { bot: { messages: store.messagesFor(id).map(clientMessage) } });",
    "const rows = store.activePath(id); broadcast({ kind: 'group', group: { messages: [...rows] } });",
    "function chat(id) { const messages = store.messagesFor(id).map(screenRow); return { messages }; }",
    "const bot = { ...record, ...wholeChat(id) };",
    "json(res, 200, { ...messagePage(id, undefined) });",
    "deps.broadcast({ kind: 'group', group: { messages: store.messagesFor(id).map(clientMessage) } });",
    "json(res, 200, { messages: store.messagesFor(id).slice(0).map(clientMessage) });",
    "json(res, 200, { messages: Array.from(store.activePath(id)) });",
    "json(res, 200, messagePage(id, Infinity));",
    "json(res, 200, { messages: store.messagesFor(id).slice(-Infinity) });",
    "const bot = { messages: [] }; bot.messages = store.messagesFor(id).map(clientMessage); broadcast({ kind: 'bot', bot });",
    "const read = id => store.messagesFor(id).map(clientMessage); json(res, 200, { messages: read(id) });",
    "function chatRows(id) { return store.messagesFor(id).map(clientMessage); } json(res, 200, { messages: chatRows(id) });",
    "const rows = store.messagesFor(id); broadcast({ messages: rows.slice(0, rows.length) });",
    "json(res, 200, { messages: await Promise.all(store.messagesFor(id).map(clientMessage)) });",
  ])("names the bounded page for an unbounded chat on the wire: %s", (source) => {
    expect(checkWholeChat([file], () => source, {})).toEqual([expect.stringContaining("newestChatPage")]);
  });

  it("allows a page and a bounded in-memory slice", () => {
    const source = "const all = store.messagesFor(id); json(res, 200, { messages: all.slice(start, stop).map(screenRow) }); broadcast({ ...await newestChatPage(id) });";
    expect(checkWholeChat([file], () => source, {})).toEqual([]);
  });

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

  it("fails the gate for a new file and for one more in a listed caller, naming the way to do it", () => {
    const [error, ...more] = checkWholeChat([file], () => find, {});
    expect(more).toEqual([]);
    expect(error).toContain(`${file}:1: loads a whole chat to find one line`);
    expect(error).toContain("store.row(threadId, id)");
    expect(error).toContain("store.findLast");
    expect(checkWholeChat([file], () => find, { [file]: { "top level": 1 } })).toEqual([]);
    expect(checkWholeChat([file], () => `{ ${find} }\n{ ${find} }`, { [file]: { "top level": 1 } })).toHaveLength(2);
  });

  it("gives one caller's read to no other caller in the file", () => {
    const source = `const routes = { closeCard: () => run(() => { ${find} }) }; class Chat { settle() { ${find} } }`;
    expect(check(source).map(({ caller }) => caller)).toEqual(["closeCard", "settle"]);
    expect(checkWholeChat([file], () => source, { [file]: { closeCard: 1, settle: 1 } })).toEqual([]);
    expect(checkWholeChat([file], () => source, { [file]: { closeCard: 2 } })).toEqual([
      expect.stringContaining("allows closeCard 2 but it has 1"), expect.stringContaining("settle may hold 0"),
    ]);
  });

  it("fails the gate when a listed caller has fewer than its entry permits", () => {
    expect(checkWholeChat([file], () => "", { [file]: { closeCard: 2 } })).toEqual([`${file}: whole-chat-finds.json allows closeCard 2 but it has 0; run node scripts/check-whole-chat.mjs --lower`]);
  });

  it("accepts the repository with only its listed ones", () => {
    expect(checkWholeChat()).toEqual([]);
  });
});
