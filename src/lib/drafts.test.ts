// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";

import { composeMessage, pasteAttachment } from "./composer-attachments";
import { getDraftAttachments } from "./drafts";

// each import of a fresh module copy stands in for one page load
const page = async () => {
  vi.resetModules();
  return import("./drafts");
};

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

it("remembers after a reload which files the box took for a failed send", async () => {
  const before = await page();
  const chip = { kind: "file", id: "f1", path: "/pc/page.html", name: "page.html", size: 4 };
  before.recoverFailedComposerSend(sent(before, { attachments: [chip] }));
  expect((await page()).failedComposerSends("bot:b1:t1")).toMatchObject([{ attached: [{ path: "/pc/page.html", name: "page.html" }] }]);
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

it("restores inline paste marks across a failed send and reload, then clears them on send", async () => {
  const before = await page();
  const draft = sent(before, { after: false, pasted: [[1, 4]] });
  expect(before.recoverFailedComposerSend(draft)).toBe("restored");
  const after = await page();
  const { pasteMarks } = await import("./composer-attachments");
  expect(after.storedDraft(draft.draftId)).toBe("hello");
  expect(pasteMarks(draft.draftId, "say hello")).toEqual([[5, 8]]);
  after.setDraft(localStorage, draft.draftId, "");
  expect(pasteMarks(draft.draftId, "hello")).toBeUndefined();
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

/** Storage that can refuse writes, or its next reads, for a moment. */
const flaky = () => {
  const real = localStorage;
  const refuse = { writes: false, reads: 0 };
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => {
      if (refuse.reads > 0 && refuse.reads--) throw new Error("no read");
      return real.getItem(key);
    },
    setItem: (key: string, value: string) => {
      if (refuse.writes) throw new Error("no write");
      real.setItem(key, value);
    },
  });
  return refuse;
};
const box = "bot:b1:t1";
const paste = pasteAttachment("kept text");

it.each(["", "newer"])("saves what the box said last once storage takes writes again: %j", async (text) => {
  const drafts = await page();
  const refuse = flaky();
  drafts.setDraft(localStorage, box, "older");
  drafts.setDraftAttachments(localStorage, box, [paste]);
  refuse.writes = true;
  drafts.setDraft(localStorage, box, text);
  expect(drafts.setDraftAttachments(localStorage, box, [])).toBe(false);
  drafts.saveLate();
  refuse.writes = false;
  drafts.saveLate();
  expect([drafts.storedDraft(box), drafts.getDraftAttachments(localStorage, box)]).toEqual([text, []]);
});

it("steps back when another window changed the box in between", async () => {
  const drafts = await page();
  const refuse = flaky();
  drafts.setDraft(localStorage, box, "older");
  refuse.writes = true;
  drafts.setDraft(localStorage, box, "");
  drafts.setDraftAttachments(localStorage, box, []);
  refuse.writes = false;
  const other = await page();
  other.setDraft(localStorage, box, "typed there");
  other.setDraftAttachments(localStorage, box, [paste]);
  drafts.saveLate();
  expect([drafts.storedDraft(box), drafts.getDraftAttachments(localStorage, box)]).toMatchObject(["typed there", [{ kind: "paste" }]]);
});

const hold = (sendId: string) => ({ threadId: "t-group", text: sendId, requestText: sendId, sendId, revision: 1, attachments: [] });
const waiting = (sendId: string) => ({ sendId, text: sendId, requestText: sendId, threadId: "t1", sending: { botId: "b1", waiting: true as const } });
const everyList = ["omb-drafts", "omb-draft-attachments", "omb-reply-drafts", "omb-failed-sends"];

it("changes no stored list whose read was refused, and saves the change later", async () => {
  const drafts = await page();
  const refuse = flaky();
  drafts.setDraft(localStorage, "bot:b2:t2", "another box");
  drafts.setDraft(localStorage, box, "older");
  drafts.setDraftAttachments(localStorage, "bot:b2:t2", [paste]);
  drafts.selectReplyDraft("bot:b2:t2", "t2", "m2");
  drafts.keepUnconfirmedSend("bot:b2:t2", waiting("kept"));
  drafts.keepUnconfirmedSend(box, waiting("answered"));
  const before = everyList.map((key) => localStorage.getItem(key));
  refuse.reads = Infinity;
  drafts.setDraft(localStorage, box, "");
  expect(drafts.setDraftAttachments(localStorage, box, [paste])).toBe(false);
  drafts.selectReplyDraft(box, "t1", "m1");
  drafts.confirmUnconfirmedSend(box, "answered");
  drafts.saveLate();
  refuse.reads = 0;
  expect(everyList.map((key) => localStorage.getItem(key))).toEqual(before);
  drafts.saveLate();
  const after = await page();
  expect([after.storedDraft("bot:b2:t2"), after.storedDraft(box)]).toEqual(["another box", ""]);
  expect(["bot:b2:t2", box].map((id) => after.getDraftAttachments(localStorage, id).length)).toEqual([1, 1]);
  expect([after.replyDraft("t2"), after.replyDraft("t1")]).toEqual(["m2", "m1"]);
  expect(after.unconfirmedSends().map(({ send }) => send.sendId)).toEqual(["kept"]);
});

it("keeps the other waiting group line when one is taken back while storage fails", async () => {
  const drafts = await page();
  const refuse = flaky();
  drafts.setRoomHolds(localStorage, "group", [hold("cancel"), hold("keep")]);
  refuse.writes = true;
  expect(drafts.changeRoomHolds(localStorage, "group", (stored) => stored.filter((each) => each.sendId !== "cancel"))).toBe(false);
  drafts.endRoomHolds("group", ["cancel"]);
  refuse.writes = false;
  refuse.reads = 1;
  drafts.saveLate();
  drafts.saveLate();
  expect((await page()).getRoomHolds(localStorage, "group").map((each) => each.sendId)).toEqual(["keep"]);
});

it("calls no line gone on a read that was refused", async () => {
  const drafts = await page();
  const refuse = flaky();
  drafts.keepUnconfirmedSend(box, waiting("pending"));
  drafts.setRoomHolds(localStorage, "group", [hold("keep")]);
  refuse.reads = 2;
  expect([drafts.unconfirmedSend("pending"), drafts.roomHoldGone(localStorage, "group", "keep")]).toEqual([undefined, false]);
  expect([drafts.unconfirmedSend("other"), drafts.roomHoldGone(localStorage, "group", "other")]).toEqual([null, true]);
});
