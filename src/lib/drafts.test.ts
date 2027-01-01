// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { composeMessage, pasteAttachment } from "./composer-attachments";
import { getDraftAttachments } from "./drafts";

// each import of a fresh module copy stands in for one page load
const page = async () => {
  vi.resetModules();
  return import("./drafts");
};

it("drops the pick after typing over just one letter of the name", async () => {
  const d = await page();
  d.noteMentionPick("case", "sam", 0, "@Sam Lee has it", "Sam");
  d.keepMentionPicks("case", "@sam Lee has it", [], 2);
  expect(d.mentionPicks("case")).toBeUndefined();
});

it("skips tags inside paste markup when locating the picked name", async () => {
  const d = await page();
  const prefix = "<pasted-text>@Alice</pasted-text> ";
  const text = "@Sam Lee has it";
  d.noteMentionPick("paste", "sam", 0, text, "Sam");
  d.keepMentionPicks("paste", prefix + text, [], prefix.length);
  expect(d.mentionPlaces("paste")).toEqual([0]);
});

it("keeps the picked spelling when a rejected line returns before a rename", async () => {
  const d = await page();
  const text = "@Sam Lee has it";
  const id = "bot:b1:t1";
  d.noteMentionPick(id, "p", 0, text, "Sam");
  const snapshot = sent(d, { after: false, text, requestText: text, mentionIds: ["p"], mentionAt: [0], picks: d.draftPicks(id) });
  d.setMentionPicks(id, undefined);
  expect(d.recoverFailedComposerSend(snapshot)).toBe("restored");
  d.keepMentionPicks(id, `**${text}**`, [{ id: "p", name: "Rae" }]);
  expect(d.mentionPicks(id)).toEqual(["p"]);
});

it("keeps the restored pick when a paste opens beside it", async () => {
  const d = await page();
  const text = "@Sam Lee has it";
  const shown = "pasted note\n";
  d.setMentionPicks("restored", ["sam"], text, [{ id: "sam", at: 0 }]);
  d.keepMentionPicks("restored", shown + text, [], shown.length);
  expect(d.mentionPicks("restored")).toEqual(["sam"]);
  expect(d.mentionPlaces("restored")).toEqual([0]);
});

it("keeps the second tag picked across reload and removal of the first", async () => {
  const before = await page();
  const sam = { id: "person", name: "Sam" };
  const line = "@Sam first, @Sam Lee second";
  before.noteMentionPick("two", sam.id, line.lastIndexOf("@"), line);
  before.setDraft(localStorage, "two", line);
  const after = await page();
  expect(after.getDraft(localStorage, "two")).toBe(line);
  after.keepMentionPicks("two", "@Sam Lee second", [sam], 0);
  expect(after.mentionPicks("two")).toEqual([sam.id]);
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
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

it("counts inline pictures waiting for the PC, excluding copies sent as files", async () => {
  const { carriesPicture } = await page();
  const upload = { kind: "upload", id: "photo", name: "photo.png", size: 14_000_000, type: "image/png", lastModified: 0, sent: 0, state: "waiting" } as const;
  expect(carriesPicture("", [{ ...upload, shrink: true }])).toBe(true);
  expect(carriesPicture("", [{ ...upload, picture: "image" }])).toBe(true);
  expect(carriesPicture("", [{ ...upload, shrink: true, picture: "file" }])).toBe(false);
  const file = { kind: "file", id: "photo", name: "photo.png", size: upload.size, path: "photo.png" } as const;
  for (const chip of [{ ...file, preview: "small.png" }, { ...file, copy: "small.png" }]) {
    expect(carriesPicture("", [chip])).toBe(carriesPicture(composeMessage("", [chip])));
  }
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

it("stores a long paste once beside a finished photo and returns both on Stop after reload", async () => {
  const before = await page();
  const photo = { kind: "image", id: "photo", path: "/pc/tree.png", name: "tree.png", mime: "image/png", size: 3 } as const;
  const paste = pasteAttachment("leaf".repeat(50_000));
  const attachments = [photo, paste];
  const requestText = composeMessage("check both", attachments);
  const sending = { botId: "b1", waiting: true, unsent: true, attachments } as const;
  expect(before.keepUnconfirmedSend("c", { sendId: "s1", threadId: "t1", text: "check both", requestText, sending })).toBe(true);
  expect(localStorage.getItem("omb-failed-sends")!.length).toBeLessThan(300_000);
  const after = await page();
  const send = after.unconfirmedSend("s1")!;
  expect(send.requestText).toBe(requestText);
  after.returnSendsToComposer("c", "t1", [{ ...send, attachments: send.sending.attachments! }]);
  expect(getDraftAttachments(localStorage, "c")).toEqual(attachments);
  expect(after.storedDraft("c")).toBe("check both");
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

it("keeps a changed paste marked across a reload, and through Undo of an emptied box", async () => {
  const before = await page();
  const { notePaste } = await import("./composer-attachments");
  notePaste("b", "run it daily");
  before.setDraft(localStorage, "b", "so run it daily", 15);
  before.setDraft(localStorage, "b", "so run it hourly", 16);
  const after = await page();
  const { pasteMarks } = await import("./composer-attachments");
  expect(after.storedDraft("b")).toBe("so run it hourly");
  after.setDraft(localStorage, "b", "so run it weekly", 16);
  expect(pasteMarks("b", "so run it weekly", 16)).toEqual([[3, 16]]);
  after.setDraft(localStorage, "b", "", 0);
  expect(after.storedDraft("b")).toBe("");
  expect(pasteMarks("b", "so run it weekly", 16)).toEqual([[3, 16]]);
});

it("keeps a line pasted with no mark left, across a reload and back from Stop, but not for words typed in another window", async () => {
  const before = await page();
  const { notePaste } = await import("./composer-attachments");
  notePaste("b", "꺼");
  before.setDraft(localStorage, "b", "알림 꺼", 4);
  before.setDraft(localStorage, "b", "알림 꺼.", 5);
  const after = await page();
  const { pasteMarks } = await import("./composer-attachments");
  expect(after.storedDraft("b")).toBe("알림 꺼.");
  expect(pasteMarks("b", "알림 꺼!", 5)).toEqual([[0, 0]]);
  after.returnSendsToComposer("c", "t1", [{ text: "알림 꺼.", requestText: "알림 꺼.", pasted: [[0, 0]], attachments: [] }]);
  expect(pasteMarks("c", "알림 꺼", 4)).toEqual([[0, 0]]);
  before.setDraft(localStorage, "b", "");
  before.setDraft(localStorage, "b", "typed there", 11);
  expect(after.storedDraft("b")).toBe("typed there");
  expect(pasteMarks("b", "typed there, too", 16)).toBeUndefined();
});

it("marks a long paste that Stop gives back as text once its line was corrected", async () => {
  const drafts = await page();
  const { pasteMarks } = await import("./composer-attachments");
  const chip = pasteAttachment("run <attached-file it daily");
  drafts.rememberQueuedDraft("s1", { text: "Sum up", requestText: composeMessage("Sum up", [chip]), attachments: [chip] });
  const requestText = composeMessage("Add up", [chip]);
  drafts.returnSendsToComposer("c", "t1", [{ ...drafts.takeQueuedDraft("s1", { text: requestText })!, requestText }]);
  const text = drafts.storedDraft("c");
  expect(text).toBe("Add up\n\nrun <attached-file it daily");
  expect(pasteMarks("c", text)).toEqual([[8, text.length]]);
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

it.each(["read", "refusal"])("a passive %s leaves both edits with their writers", async (how) => {
  const here = await page();
  const there = await page();
  const refuse = flaky();
  here.setDraft(localStorage, box, "first");
  there.setDraft(localStorage, box, "second");
  if (how === "read") {
    expect(here.storedDraft(box)).toBe("second");
    here.setDraft(localStorage, box, "");
  } else {
    refuse.reads = 1;
    here.setDraft(localStorage, box, "third");
    here.saveLate();
    expect(here.storedDraft(box)).toBe("third");
  }
  expect(there.storedDraft(box)).toBe("second");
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
const everyList = ["omb-drafts", "omb-draft-attachments", "omb-reply-drafts", "omb-failed-sends", "omb-edit-drafts"];
const correct = (drafts: Awaited<ReturnType<typeof page>>, threadId: string, id: string) =>
  drafts.typeEdit(drafts.startEdit(threadId, { id, role: "user", text: "as sent" }), `${id} corrected`, []);

it("changes no stored list whose read was refused, and saves the change later", async () => {
  const drafts = await page();
  const refuse = flaky();
  drafts.setDraft(localStorage, "bot:b2:t2", "another box");
  drafts.setDraft(localStorage, box, "older");
  drafts.setDraftAttachments(localStorage, "bot:b2:t2", [paste]);
  drafts.selectReplyDraft("bot:b2:t2", "t2", "m2");
  drafts.keepUnconfirmedSend("bot:b2:t2", waiting("kept"));
  drafts.keepUnconfirmedSend(box, waiting("answered"));
  correct(drafts, "t2", "m2");
  const before = everyList.map((key) => localStorage.getItem(key));
  refuse.reads = Infinity;
  drafts.setDraft(localStorage, box, "");
  expect(drafts.setDraftAttachments(localStorage, box, [paste])).toBe(false);
  drafts.selectReplyDraft(box, "t1", "m1");
  drafts.confirmUnconfirmedSend(box, "answered");
  correct(drafts, "t1", "m1");
  drafts.saveLate();
  refuse.reads = 0;
  expect(everyList.map((key) => localStorage.getItem(key))).toEqual(before);
  drafts.saveLate();
  const after = await page();
  expect([after.storedDraft("bot:b2:t2"), after.storedDraft(box)]).toEqual(["another box", ""]);
  expect(["bot:b2:t2", box].map((id) => after.getDraftAttachments(localStorage, id).length)).toEqual([1, 1]);
  expect([after.replyDraft("t2"), after.replyDraft("t1")]).toEqual(["m2", "m1"]);
  expect(["t2", "t1"].map((threadId, index) => after.startEdit(threadId, { id: `m${2 - index}`, role: "user", text: "as sent" }).text)).toEqual(["m2 corrected", "m1 corrected"]);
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

const chip = (name: string) => ({ kind: "file" as const, id: name, path: `/pc/${name}`, name, size: 4 });

it.each([false, true])("does not bring back a removed file on a chat switch (newer file in another window: %s)", async (newer) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const here = await page();
  const other = await page();
  const key = "omb-draft-attachments";
  const attachElsewhere = (name: string) => {
    const before = localStorage.getItem(key);
    other.setDraftAttachments(localStorage, box, [chip(name)]);
    here.draftChangedElsewhere(key, before, localStorage.getItem(key));
  };
  let chips: string[] = [];
  let remove!: () => void;
  const Box = () => {
    const [, , files, setFiles] = here.useComposerDraft(box);
    chips = files.map(file => file.id);
    remove = () => setFiles(current => current.filter(file => file.id !== files[0].id));
    return null;
  };
  const root = createRoot(document.createElement("div"));
  const visit = () => act(async () => root.render(createElement(Box)));
  await visit();
  await act(async () => root.render(null));
  attachElsewhere("notes.txt");
  await visit();
  expect(chips).toEqual(["notes.txt"]);
  if (newer) {
    attachElsewhere("budget.txt");
    expect(here.getDraftAttachments(localStorage, box)).toEqual([chip("budget.txt")]);
  }
  await act(async () => remove());
  expect(chips).toEqual([]);
  await act(async () => root.render(null));
  await visit();
  expect(chips).toEqual(newer ? ["budget.txt"] : []);
  await act(async () => root.unmount());
});

it.each(["Stop", "a refused room line", "a waiting line taken back"])("%s puts words back ahead of what this window's box holds, not another window's", async (way) => {
  const drafts = await page();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const line = { id: "q1", queueId: "q1", text: "asked" };
  let words = "";
  let chips: string[] = [];
  let write!: (next: string) => void;
  let attach!: (next: ReturnType<typeof chip>[]) => void;
  const Box = () => {
    const [text, setText, attachments, setAttachments] = drafts.useComposerDraft(box);
    [words, write, chips, attach] = [text, setText, attachments.map(({ id }) => id), setAttachments];
    return null;
  };
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(Box)));
  await act(async () => { write("typed here"); attach([chip("here")]); });
  localStorage.setItem("omb-drafts", JSON.stringify({ [box]: "typed there" }));
  localStorage.setItem("omb-draft-attachments", JSON.stringify({ [box]: [chip("there")] }));
  await act(async () => {
    if (way === "Stop") drafts.returnSendsToComposer(box, "t1", [{ text: "came back", requestText: "came back", attachments: [] }]);
    else if (way === "a refused room line") drafts.settleRoomSend(box, "came back", new Set(), true);
    else {
      drafts.typeEdit(drafts.startEdit("t1", line as never), "came back", []);
      drafts.returnLineEdit(box, "t1", line);
    }
  });
  expect([words, chips, drafts.storedDraft(box)]).toEqual(["came back\n\ntyped here", ["here"], "came back\n\ntyped here"]);
  expect(JSON.parse(localStorage.getItem("omb-drafts")!)[box]).toBe("typed there");
  expect(JSON.parse(localStorage.getItem("omb-draft-attachments")!)[box]).toEqual([chip("there")]);
  // also after a look at another chat
  await act(async () => root.render(null));
  await act(async () => root.render(createElement(Box)));
  expect([words, chips]).toEqual(["came back\n\ntyped here", ["here"]]);
  await act(async () => root.unmount());
});

it("drops the chips of a sent room line and leaves the words this window shows", async () => {
  const { useDraft, setDraft, settleRoomSend } = await page();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let words = "";
  let write!: (next: string) => void;
  const Box = () => {
    [words, write] = useDraft(box);
    return null;
  };
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(Box)));
  await act(async () => write("typed here"));
  setDraft(localStorage, box, "typed in the other window");
  await act(async () => settleRoomSend(box, "sent", new Set(), false));
  expect(words).toBe("typed here");
  await act(async () => root.unmount());
});
