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
