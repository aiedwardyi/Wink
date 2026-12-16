// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";

import { composeMessage, pasteAttachment } from "./composer-attachments";
import { getDraftAttachments } from "./drafts";

// each import of a fresh module copy stands in for one page load
const page = async () => {
  vi.resetModules();
  return import("./drafts");
};

it("remembers an inline paste across restart and forgets it when cleared", async () => {
  const text = "Please remember the contract renews in March. ".repeat(10).trim();
  const drafts = await page();
  drafts.setDraft(localStorage, "a", text, [[0, text.length]]);
  const restored = await page();
  expect(restored.draftPastes(localStorage, "a")).toEqual([[0, text.length]]);
  restored.setDraft(localStorage, "a", "");
  restored.setDraft(localStorage, "a", text);
  expect(restored.draftPastes(localStorage, "a")).toEqual([]);
});

it("keeps paste positions when a stopped line returns before a new draft", async () => {
  const drafts = await page();
  drafts.setDraft(localStorage, "same", "abc", [[0, 1]]);
  drafts.returnSendsToComposer("same", "thread", [{ text: "abc", requestText: "abc", attachments: [], pasted: [[1, 2]] }]);
  expect(drafts.draftPastes(localStorage, "same")).toEqual([[1, 2], [5, 6]]);
});

it("checks only older versions of this chat and keeps the command if draft storage fails", async () => {
  const drafts = await page();
  function put(chatId: string, threadId: string) {
    const key = "wink.unanswered:/api/t3/screen/b/" + threadId + ":cmd";
    localStorage.setItem(key, JSON.stringify({ at: 1, chatId, payload: { text: threadId, threadId, messageId: "m" } }));
    return key;
  }
  const old = put("t1", "earlier"), next = put("t1", "current"), other = put("t2", "another");
  const check = vi.fn(async () => [{ received: false }]);
  const restore = () => drafts.restorePageDrafts("b", "t1", "current", check);
  const store = localStorage;
  vi.stubGlobal("localStorage", {
    getItem: store.getItem.bind(store), removeItem: store.removeItem.bind(store),
    key: store.key.bind(store), length: store.length, setItem() { throw new Error("full"); },
  });
  try { await restore(); } finally { vi.unstubAllGlobals(); }
  expect(localStorage.getItem(old)).not.toBeNull();
  expect(check).toHaveBeenCalledWith([{ threadId: "earlier", messageId: "m" }]);
  await restore();
  await restore();
  expect(drafts.storedDraft("bot:b:t1")).toBe("earlier");
  expect(localStorage.getItem(old)).toBeNull();
  expect(localStorage.getItem(next)).not.toBeNull();
  expect(localStorage.getItem(other)).not.toBeNull();
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

const sent = (drafts: Awaited<ReturnType<typeof page>>, over = {}) => ({
  draftId: "bot:b1:t1",
  revision: drafts.draftRevision("bot:b1:t1"),
  attachments: [],
  sendId: "send-1",
  text: "hello",
  requestText: "hello",
  threadId: "t1",
  after: true,
  ...over,
});

it("keeps a reply target across a reload until it is sent or cleared", async () => {
  const before = await page();
  before.selectReplyDraft("bot:b1:t1", "t1", "m7");
  const after = await page();
  expect(after.replyDraft("t1")).toBe("m7");
  after.clearReplyDraft("t1");
  expect((await page()).replyDraft("t1")).toBeUndefined();
});

it("brings a failed send back after a reload with its sendId", async () => {
  const before = await page();
  expect(before.recoverFailedComposerSend(sent(before))).toBe("outbox");
  const after = await page();
  expect(after.failedComposerSends("bot:b1:t1")).toMatchObject([{ sendId: "send-1", text: "hello", threadId: "t1", after: true }]);
});

it("drops a row from storage on retry or dismiss", async () => {
  const before = await page();
  before.recoverFailedComposerSend(sent(before));
  before.recoverFailedComposerSend(sent(before, { sendId: "send-2" }));
  const [first, second] = before.failedComposerSends("bot:b1:t1");
  before.forgetFailedComposerSend("bot:b1:t1", first.id);
  expect((await page()).failedComposerSends("bot:b1:t1").map((s) => s.sendId)).toEqual(["send-2"]);
  before.forgetFailedComposerSend("bot:b1:t1", second.id);
  expect((await page()).failedComposerSends("bot:b1:t1")).toEqual([]);
});

it.each([true, false])("two windows dismiss only A when B already exists = %s", async before => {
  const one = await page();
  const id = "bot:b1:t1";
  const add = (text: string) => one.returnSendsToComposer(id, "t1", ["first", text].map(value => ({
    text: value, requestText: value, attachments: [],
  })));
  add("A");
  const two = await page();
  const [a] = two.failedComposerSends(id);
  if (before) add("B");
  two.forgetFailedComposerSend(id, a.id);
  if (!before) add("B");
  for (const copy of [await page(), one, two]) expect(copy.failedComposerSends(id).map(row => row.text)).toEqual(["B"]);
});

it("opens old drafts, failed rows and waiting rows alongside newer ones", async () => {
  const id = "bot:b1:t1";
  const old = { id: "old", sendId: "first", text: "first", requestText: "first", threadId: "t1" };
  localStorage.setItem("omb-drafts", JSON.stringify({ [id]: "still typing" }));
  localStorage.setItem("omb-failed-sends", JSON.stringify({ [id]: [
    old, { ...old, id: "send", sendId: "pending", sending: { botId: "b1" } },
  ] }));
  const one = await page();
  one.rememberFailedComposerSend(id, { ...old, sendId: "second", text: "second" });
  const two = await page();
  expect(two.storedDraft(id)).toBe("still typing");
  expect(two.failedComposerSends(id).map(row => row.sendId)).toEqual(["first", "second"]);
  two.forgetFailedComposerSend(id, "old");
  expect(two.unconfirmedSends().map(row => row.send.sendId)).toEqual(["pending"]);
  two.confirmUnconfirmedSend(id, "pending");
  expect((await page()).failedComposerSends(id).map(row => row.text)).toEqual(["second"]);
});

it("keeps a send waiting on the PC out of the failed rows, across their writes, until confirmed", async () => {
  const before = await page();
  before.keepUnconfirmedSend("bot:b1:t1", { sendId: "send-9", text: "hi", requestText: "hi", threadId: "t1", sending: { botId: "b1" } });
  expect(before.failedComposerSends("bot:b1:t1")).toEqual([]);
  before.recoverFailedComposerSend(sent(before));
  const [failed] = before.failedComposerSends("bot:b1:t1");
  before.forgetFailedComposerSend("bot:b1:t1", failed.id);
  const after = await page();
  expect(after.failedComposerSends("bot:b1:t1")).toEqual([]);
  expect(after.unconfirmedSends()).toMatchObject([{ draftId: "bot:b1:t1", send: { sendId: "send-9", sending: { botId: "b1" } } }]);
  after.confirmUnconfirmedSend("bot:b1:t1", "send-9");
  expect((await page()).unconfirmedSends()).toEqual([]);
});

it("keeps a mid-text paste in place when Stop puts a send back ahead of the draft", async () => {
  const drafts = await page();
  const paste = { ...pasteAttachment("AAA"), at: 8 };
  drafts.restoreComposerDraft("bot:b1:t1", { text: "Compare this one", attachments: [paste] });
  drafts.returnSendsToComposer("bot:b1:t1", "t1", [{ text: "use this", requestText: "use this", attachments: [] }]);
  const text = drafts.storedDraft("bot:b1:t1");
  expect(composeMessage(text, getDraftAttachments(localStorage, "bot:b1:t1"))).toBe(
    'use this\n\nCompare\n\n<pasted-text index="1">\nAAA\n</pasted-text>\n\nthis one',
  );
});

it("keeps sending when storage throws", async () => {
  const boom = () => {
    throw new Error("blocked");
  };
  vi.stubGlobal("localStorage", { getItem: boom, setItem: boom });
  const drafts = await page();
  expect(drafts.recoverFailedComposerSend(sent(drafts))).toBe("outbox");
  const [failed] = drafts.failedComposerSends("bot:b1:t1");
  expect(failed.sendId).toBe("send-1");
  drafts.forgetFailedComposerSend("bot:b1:t1", failed.id);
  expect(drafts.failedComposerSends("bot:b1:t1")).toEqual([]);
});

it("changes a waiting row into a refusal without ever removing its only copy", async () => {
  const drafts = await page();
  const draftId = "bot:b1:t1";
  const input = { sendId: "waiting", text: "private", requestText: "private", threadId: "t1" };
  drafts.keepUnconfirmedSend(draftId, { ...input, sending: { botId: "b1", waiting: true } });
  const key = drafts.SENDING_PREFIX + input.sendId;
  const original = JSON.parse(localStorage.getItem(key)!);
  drafts.rememberFailedComposerSend(draftId, input);
  drafts.confirmUnconfirmedSend(draftId, input.sendId);
  const saved = JSON.parse(localStorage.getItem(key)!);
  expect(saved).toMatchObject({ position: original.position, draftId, send: input });
  expect(saved.send.sending).toBeUndefined();
  const again = await page();
  expect(again.unconfirmedSends()).toEqual([]);
  expect(again.failedComposerSends(draftId)).toHaveLength(1);
});

it("keeps a stopped line in its row with a fresh retry ID if the editor cannot fit it", async () => {
  const drafts = await page();
  const id = "bot:b1:t1", sendId = crypto.randomUUID();
  const line = { text: "stopped", requestText: "stopped", replyToId: "quote" };
  drafts.keepUnconfirmedSend(id, { ...line, sendId, threadId: "t1", sending: { botId: "b1", waiting: true } });
  const store = localStorage;
  vi.stubGlobal("localStorage", {
    getItem: store.getItem.bind(store), removeItem: store.removeItem.bind(store),
    key: store.key.bind(store), length: store.length,
    setItem(key: string, value: string) {
      if (value.length > (store.getItem(key)?.length ?? 0)) throw new Error("full");
      store.setItem(key, value);
    },
  });
  drafts.returnSendsToComposer(id, "t1", [{ ...line, waitingId: sendId, attachments: [] }]);
  vi.unstubAllGlobals();
  const again = await page();
  expect(again.unconfirmedSends()).toEqual([]);
  expect(again.failedComposerSends(id)).toMatchObject([{ ...line, id: sendId, returned: true }]);
  expect(again.failedComposerSends(id)[0].sendId).not.toBe(sendId);
});

it("keeps the saved row if even overwriting it is blocked", async () => {
  const drafts = await page();
  const id = "bot:b1:t1";
  const input = { sendId: "pending", text: "important", requestText: "important", threadId: "t1" };
  drafts.keepUnconfirmedSend(id, { ...input, sending: { botId: "b1", waiting: true } });
  const store = localStorage;
  vi.stubGlobal("localStorage", {
    getItem: store.getItem.bind(store), removeItem: store.removeItem.bind(store),
    key: store.key.bind(store), length: store.length, setItem() { throw new Error("blocked"); },
  });
  drafts.rememberFailedComposerSend(id, input);
  drafts.confirmUnconfirmedSend(id, input.sendId);
  expect(drafts.failedComposerSends(id)).toMatchObject([input]);
  expect(store.getItem(drafts.SENDING_PREFIX + "pending")).toContain("important");
});
