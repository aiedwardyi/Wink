// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";

import { composeMessage, pasteAttachment } from "./composer-attachments";
import { setDraft, getDraftAttachments } from "./drafts";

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

it.each([1, 2])("restores each page message once after a crash (%i equal lines)", async count => {
  const id = "bot:b:t1";
  setDraft(localStorage, id, "still typing");
  const keys = Array.from({ length: count }, (_, at) => {
    const key = "wink.unanswered:/api/t3/screen/b/current:" + at;
    const payload = { type: "draft", threadId: "current", messageId: "m" + at, text: "pick apples" };
    localStorage.setItem(key, JSON.stringify({ at, chatId: "t1", payload }));
    return key;
  });
  const recover = async () => {
    const drafts = await page();
    await drafts.restorePageDrafts("b", "t1", "current", async rows => rows.map(() => ({ received: false })));
    return drafts.storedDraft(id);
  };
  const store = localStorage;
  vi.stubGlobal("localStorage", {
    getItem: store.getItem.bind(store), setItem: store.setItem.bind(store),
    key: store.key.bind(store), get length() { return store.length; },
    removeItem(key: string) {
      if (key === keys.at(-1)) throw new Error("closed");
      store.removeItem(key);
    },
  });
  try { await expect(recover()).rejects.toThrow("closed"); } finally { vi.unstubAllGlobals(); }
  const expected = "still typing" + "\n\npick apples".repeat(count);
  const reopened = await page();
  expect(reopened.storedDraft(id)).toBe(expected);
  const edited = count === 2 ? expected + " today" : expected;
  if (count === 2) reopened.setDraft(localStorage, id, edited);
  expect(await recover()).toBe(edited);
  expect(await recover()).toBe(edited);
  expect(keys.map(key => localStorage.getItem(key))).toEqual(keys.map(() => null));
});

it("keeps missing files available to pick again and finishes the other receipts", async () => {
  const drafts = await page();
  const { earlierPageCommands, waitForPageCommands } = await import("./unsent");
  const id = "bot:b:t1";
  const keys = ["lost", "received", "valid"].map((text, i) => {
    const key = "wink.unanswered:/api/t3/screen/b/earlier:" + text;
    const attachments = (i === 0 ? ["missing", "broken"] : [text]).map(id => ({
      id, name: id + ".png", sizeBytes: 42, mimeType: "image/png",
    }));
    const payload = { type: "message.dispatch", threadId: "earlier", messageId: text, commandId: text, text, attachments };
    localStorage.setItem(key, JSON.stringify({ chatId: "t1", at: i, payload }));
    return key;
  });
  const resume = vi.fn();
  const stop = waitForPageCommands(keys, resume);
  const collect = () => drafts.restorePageDrafts("b", "t1", "current", async () => [
    { received: false, files: [null, "no usable file tag"] },
    { received: true },
    { received: false, files: ['<attached-image path="C:/data/good.png" />'] },
  ]);
  try { await collect(); } finally { stop?.(); }
  expect(resume).toHaveBeenCalledTimes(1);
  expect(earlierPageCommands("b", "t1")).toBeUndefined();
  expect(keys.map(key => localStorage.getItem(key))).toEqual([null, null, null]);
  await collect();
  const again = await page();
  expect(again.storedDraft(id)).toBe("lost\n\nvalid");
  expect(again.getDraftAttachments(localStorage, id)).toMatchObject([
    { id: "missing", name: "missing.png", size: 42, kind: "upload", state: "repick" },
    { id: "broken", name: "broken.png", size: 42, kind: "upload", state: "repick" },
    { id: "valid", kind: "image", path: "C:/data/good.png" },
  ]);
});

it("releases the next message even when the recovered draft only fits in its original slot", async () => {
  const drafts = await page();
  const { waitForPageCommands } = await import("./unsent");
  const key = "wink.unanswered:/api/t3/screen/b/old:c";
  const payload = { type: "message.dispatch", commandId: "c", threadId: "old", messageId: "m", text: "words" };
  const store = localStorage;
  store.setItem(key, JSON.stringify({ chatId: "t1", at: 1, payload }));
  vi.stubGlobal("localStorage", {
    getItem: store.getItem.bind(store), removeItem: store.removeItem.bind(store),
    key: store.key.bind(store), length: store.length,
    setItem(k: string, value: string) {
      if (value.length > (store.getItem(k)?.length ?? 0)) throw new Error("full");
      store.setItem(k, value);
    },
  });
  const resume = vi.fn();
  const stop = waitForPageCommands(key, resume);
  const collect = () => drafts.restorePageDrafts("b", "t1", "current", async () => [{ received: false }]);
  try { await collect(); } finally { stop?.(); vi.unstubAllGlobals(); }
  expect(resume).toHaveBeenCalledTimes(1);
  expect(JSON.parse(store.getItem(key)!).payload).toMatchObject({ type: "draft", text: "words" });
  await collect();
  expect(drafts.storedDraft("bot:b:t1")).toBe("words");
  expect(store.getItem(key)).toBeNull();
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

// Every window holds its own lock until it is closed.
function windowLocks() {
  const open = new Map<string, Promise<void>>();
  const close: Array<() => void> = [];
  vi.stubGlobal("navigator", { locks: { async request(name: string, _: unknown, run?: () => void) {
    if (!run) return void open.set(name, new Promise(resolve => close.push(resolve)));
    await open.get(name);
    run();
  } } });
  return close;
}

it("keeps each window's draft apart once its page is open and hands over a closed window's", async () => {
  const id = "bot:b1:t1";
  const close = windowLocks();
  localStorage.setItem("omb-drafts", JSON.stringify({ [id]: "first" }));
  const one = await page(), two = await page(), next = await page();
  for (const window of [one, two]) window.ownDraft(id, "t1");
  two.recoverFailedComposerSend(sent(two, { after: false, text: "second", attachments: [pasteAttachment("AAA")] }));
  two.rememberReplyDraft("t1", "m7");
  const draft = (window: typeof one) => [window.storedDraft(id), window.getDraftAttachments(localStorage, id).length, window.restoredSendId(id), window.replyDraft("t1")];
  for (let i = 0; i < 2; i++) next.adoptDrafts(id, "t1");
  expect([one, two, next].map(draft)).toEqual([["first", 0, undefined, undefined], ["second", 1, "send-1", "m7"], ["", 0, undefined, undefined]]);
  close[1]();
  await vi.waitFor(() => expect(next.storedDraft(id)).toBe("second"));
  await new Promise(resolve => setTimeout(resolve));
  expect(draft(next)).toEqual(["second", 1, "send-1", "m7"]);
  expect(draft(one)).toEqual(["first", 0, undefined, undefined]);
  // Two drafts in one box are a new message.
  close[0]();
  await vi.waitFor(() => expect(draft(next)).toEqual(["first\n\nsecond", 1, undefined, "m7"]));
  next.clearBotDrafts({ botId: "b1", threadIds: ["t1"] }, () => {});
  expect(draft(await page())).toEqual(["", 0, undefined, undefined]);
  expect(Object.keys(localStorage).filter(key => key.includes("#"))).toEqual([]);
});

it.each(["before", "after"])("restores a closed window's page message once when its copy is taken in %s the check", async when => {
  const id = "bot:b:t1", key = "wink.unanswered:/api/t3/screen/b/current:1";
  const close = windowLocks();
  localStorage.setItem(key, JSON.stringify({ at: 1, chatId: "t1",
    payload: { type: "draft", threadId: "current", messageId: "m1", text: "pick apples" } }));
  const recover = (drafts: Awaited<ReturnType<typeof page>>) =>
    drafts.restorePageDrafts("b", "t1", "current", async rows => rows.map(() => ({ received: false })));
  const one = await page(), two = await page();
  one.ownDraft(id, "t1");
  const store = localStorage;
  // The window is gone before it can drop the original.
  vi.stubGlobal("localStorage", { getItem: store.getItem.bind(store), setItem: store.setItem.bind(store),
    key: store.key.bind(store), get length() { return store.length; }, removeItem() { throw new Error("closed"); } });
  await expect(recover(one)).rejects.toThrow("closed");
  vi.stubGlobal("localStorage", store);
  close[0]();
  if (when === "after") await recover(two);
  two.adoptDrafts(id, "t1");
  await vi.waitFor(() => expect(two.storedDraft(id)).toBe("pick apples"));
  await recover(two);
  expect(two.storedDraft(id)).toBe("pick apples");
  expect(localStorage.getItem(key)).toBeNull();
});

it("opens a chat when storage takes no writes", async () => {
  windowLocks();
  const drafts = await page();
  vi.stubGlobal("localStorage", { getItem: () => null, removeItem() {}, key: () => null, length: 0, setItem() { throw new Error("blocked"); } });
  expect(() => drafts.ownDraft("bot:b1:t1", "t1")).not.toThrow();
});

it("leaves a draft where it is when there is no room for two copies", async () => {
  const id = "bot:b1:t1";
  windowLocks();
  const drafts = await page();
  drafts.restoreComposerDraft(id, { text: "words", attachments: [pasteAttachment("AAA")] });
  const store = localStorage;
  vi.stubGlobal("localStorage", {
    getItem: store.getItem.bind(store), removeItem: store.removeItem.bind(store),
    key: store.key.bind(store), length: store.length,
    setItem(key: string, value: string) {
      if (key.startsWith("omb-draft-attachments#")) throw new Error("full");
      store.setItem(key, value);
    },
  });
  drafts.ownDraft(id, "t1");
  vi.unstubAllGlobals();
  expect(drafts.storedDraft(id)).toBe("words");
  expect(drafts.getDraftAttachments(localStorage, id)).toHaveLength(1);
  expect(Object.keys(localStorage).filter(key => key.includes("#"))).toEqual([]);
});
