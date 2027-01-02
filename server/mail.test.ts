import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { _resetCommsRoots, rootForStart } from "./comms-root.ts";
import { recordDelegationReceipt } from "./delegation-ledger.ts";
import { handFoldedMail, handMail, hasUnreadReplyWake, mailForTurn, mailReplayText, markMailRead, markPaneMailRead, registerReplyWake, settleMail, stopReplyWakes, toolMailResult, unreadMail } from "./mail.ts";
import { recoverHandedMail } from "./mail-index.ts";
import { bootRowsNow } from "./testing/boot-rows.ts";
import { PaneWakeScheduler } from "./pane-wake.ts";
import { Store } from "./store.ts";

let store: Store;
let bot: ReturnType<Store["createBot"]>;
beforeEach(() => {
  store = new Store(() => ({ instanceId: "claude", model: "fake" }));
  bot = store.createBot();
});
afterEach(() => vi.useRealTimers());

function reply(text: string, taskId = "task", threadId = bot.threadId) {
  return store.appendMessage(threadId, { role: "bot", kind: "activity", text, comm: { groupId: "dm", withBotId: "peer", withName: "Peer", withColor: "blue", peer: "reply", taskId, mailKey: `${taskId}:reply:${threadId}`, state: "done" } });
}

it("releases only the abandoned fold the boot worker found", () => {
  const { threadId } = bot;
  const first = reply("first", "first");
  const second = reply("second", "second");
  handFoldedMail(store, threadId, mailForTurn(store, threadId), [], "abandoned");
  const found = bootRowsNow().handed;
  const comm = store.row(threadId, second.id)!.comm!;
  store.patchRow(threadId, second.id, { comm: { ...comm, read: { ...comm.read!, turnId: "peer" } } });
  recoverHandedMail(store, found, Date.now() + 1);
  expect(mailForTurn(store, threadId).map(part => part.id)).toEqual([first.id]);
});

it("keeps the furthest room mail acknowledgment when a shorter prompt starts last", () => {
  const row = reply("x".repeat(10500));
  const small = mailForTurn(store, bot.threadId, [], 10000);
  const large = mailForTurn(store, bot.threadId);
  expect(small[0].upto).toBeLessThan(large[0].upto);
  markMailRead(store, bot.threadId, large, "first");
  markMailRead(store, bot.threadId, small, "last");
  expect(store.row(bot.threadId, row.id)?.comm?.read).toMatchObject({ turnId: "first", upto: 10500 });
  expect(unreadMail(store, bot.threadId)).toEqual([]);
});

it("keeps unread replies across user boundaries and duplicate publication", () => {
  store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "u0" });
  const first = reply("r1", "one");
  const second = reply("r2", "two");
  markMailRead(store, bot.threadId, [{ id: first.id, upto: 2 }], "turn");
  store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "u1" });
  expect(reply("r2", "two").id).toBe(second.id);
  expect(mailForTurn(store, bot.threadId).map((part) => part.id)).toEqual([second.id]);
  const reopened = new Store(() => ({ instanceId: "claude", model: "fake" }));
  expect(unreadMail(reopened, bot.threadId).map((row) => row.id)).toEqual([second.id]);
});

it("delivers a long reply whole over bounded, word-aligned folds", () => {
  const text = Array.from({ length: 100 }, (_, i) => `line ${i}: the tests passed with no missing results`).join("\n");
  const row = reply(text);
  let upto = 0;
  for (let i = 0; i < 20 && upto < text.length; i++) {
    const parts = mailForTurn(store, bot.threadId, [], 1000);
    expect(parts).toHaveLength(1);
    const part = parts[0];
    expect(part.upto).toBeGreaterThan(upto);
    expect(part.text).toContain(text.slice(upto, part.upto));
    if (part.upto < text.length) expect(/[\s]/.test(text[part.upto - 1])).toBe(true);
    expect(Math.ceil(Buffer.byteLength(part.text, "utf8") / 3) + 6).toBeLessThanOrEqual(325);
    markMailRead(store, bot.threadId, parts, `turn-${i}`);
    upto = part.upto;
  }
  expect(upto).toBe(text.length);
  expect(unreadMail(store, bot.threadId)).toEqual([]);
  expect(mailReplayText(store.messagesFor(bot.threadId).find((m) => m.id === row.id)!)).toContain(text);
});

it("still marks where a long reply continues without a lookup tool", () => {
  reply("x".repeat(5000));
  expect(mailForTurn(store, bot.threadId, [], 1000, 0, undefined, false, new Set(), true)).toEqual([]);
  const [part] = mailForTurn(store, bot.threadId, [], 1000, 0, undefined, false, new Set(["peer"]), true);
  expect(part!.text).toContain("Reply continues next turn");
  expect(part!.text).not.toContain("check_delegation");
  expect(mailForTurn(store, bot.threadId, [], 1000)[0]!.text).toContain("check_delegation");
});

it("folds a long reply with no whitespace and the reply after it", () => {
  const long = reply("x".repeat(5000));
  const later = reply("later reply", "later");
  for (let i = 0; i < 20 && unreadMail(store, bot.threadId).length; i++) {
    const parts = mailForTurn(store, bot.threadId, [], 1000);
    expect(parts.length).toBeGreaterThan(0);
    expect(Math.ceil(Buffer.byteLength(parts[0].text, "utf8") / 3) + 6).toBeLessThanOrEqual(325);
    markMailRead(store, bot.threadId, parts, `turn-${i}`);
  }
  const rows = store.messagesFor(bot.threadId);
  expect(rows.find((row) => row.id === long.id)?.comm?.read?.upto).toBe(5000);
  expect(rows.find((row) => row.id === later.id)?.comm?.read?.state).toBe("read");
});

it.each([[false, undefined], [true, "cancelled"], [true, "interrupted"]])("reverts a handover after ok=%s, stop=%s", (ok, reason) => {
  reply("unread");
  handMail(store, bot.threadId, "task", "turn", "request");
  expect(mailForTurn(store, bot.threadId)).toEqual([]);
  settleMail(store, bot.threadId, "turn", ok, reason);
  expect(mailForTurn(store, bot.threadId)[0].text).toContain("unread");
});

it("commits a tool handover only in the caller's session on clean settle", () => {
  reply("mine");
  const other = store.createTask(bot.id, "other", false)!;
  reply("other", "task", other.threadId);
  handMail(store, bot.threadId, "task", "turn", "request");
  settleMail(store, bot.threadId, "turn", true);
  expect(unreadMail(store, bot.threadId)).toEqual([]);
  expect(unreadMail(store, other.threadId)).toHaveLength(1);
});

it("excludes a consumed pane question from the mail fold", () => {
  const row = reply("Which branch?");
  markPaneMailRead(store, bot.threadId, [row.id], "turn", "steer");
  expect(mailForTurn(store, bot.threadId)).toEqual([]);
});

it("skips legacy rows and does not mark a fold before dispatch accepts it", () => {
  store.appendMessage(bot.threadId, { role: "bot", kind: "activity", text: "legacy", comm: { groupId: "dm", withBotId: "b", withName: "B", withColor: "blue", peer: "reply" } });
  const row = reply("new reply");
  mailForTurn(store, bot.threadId);
  expect(unreadMail(store, bot.threadId).map((r) => r.id)).toEqual([row.id]);
  expect(mailReplayText(row)).toBeNull();
});

it("does not wake for either stopped reply after a failed save", async () => {
  for (const key of ["earlier", "later"]) {
    const row = reply(key, key);
    store.patchMessage(bot.threadId, row.id, { comm: { ...row.comm!, wake: true } });
    registerReplyWake(row);
  }
  const patch = vi.spyOn(store, "patchMessage").mockImplementationOnce(() => { throw new Error("disk full"); });
  expect(() => stopReplyWakes(store, bot.threadId)).toThrow("disk full");
  patch.mockRestore();
  expect(hasUnreadReplyWake(store, bot.threadId)).toBe(false);
  expect(mailForTurn(store, bot.threadId)).toHaveLength(2);
  vi.resetModules();
  const { initializeSteerQueue } = await import("./steer-queue.ts");
  const mail = await import("./mail.ts");
  const reopened = new Store(() => ({ instanceId: "claude", model: "fake" }));
  initializeSteerQueue(reopened);
  expect(mail.hasUnreadReplyWake(reopened, bot.threadId)).toBe(false);
});

it("rearms a failed handover only when that reply already qualified for a wake", () => {
  const row = reply("passive reply");
  handMail(store, bot.threadId, "task", "busy", "request");
  expect(settleMail(store, bot.threadId, "busy", false)).toBe(false);
  expect(hasUnreadReplyWake(store, bot.threadId)).toBe(false);
  registerReplyWake(row);
  handMail(store, bot.threadId, "task", "pull", "request");
  expect(settleMail(store, bot.threadId, "pull", false)).toBe(true);
  expect(hasUnreadReplyWake(store, bot.threadId)).toBe(true);
});

it("keeps the unreturned tail of a clipped tool result unread", () => {
  const text = "report line\n".repeat(1800);
  reply(text);
  const result = `${text.slice(0, 16000)}\n\n[reply cut]`;
  expect(toolMailResult(store, bot.threadId, "task", result, { turnId: "turn", requestId: "request" })).toBe(`${text.slice(0, 16000)}\n\n[Reply continues; check_delegation task]`);
  settleMail(store, bot.threadId, "turn", true);
  expect(unreadMail(store, bot.threadId)[0].comm?.read?.upto).toBe(16000);
  expect(mailForTurn(store, bot.threadId)[0].text).toContain(text.slice(16000));
});

it("debounces reply bursts and wakes for every one of 60", async () => {
  vi.useFakeTimers();
  _resetCommsRoots();
  const root = rootForStart(bot.threadId, { kind: "human", messageKey: "send-1" })!;
  const wake = vi.fn(() => markMailRead(store, bot.threadId, mailForTurn(store, bot.threadId), "wake"));
  const scheduler = new PaneWakeScheduler({ enabled: () => true, busy: () => false, hasNotes: () => unreadMail(store, bot.threadId).length > 0, wake });
  for (let i = 0; i < 60; i++) {
    recordDelegationReceipt({ id: String(i), sourceThreadId: bot.threadId, toBotId: "peer", toBotName: "Peer", status: "done", root });
    registerReplyWake(reply(`reply ${i}`, String(i)));
    scheduler.noteArrived(bot.id, bot.threadId);
    scheduler.noteArrived(bot.id, bot.threadId);
    await vi.advanceTimersByTimeAsync(3000);
  }
  expect(wake).toHaveBeenCalledTimes(60);
  expect(unreadMail(store, bot.threadId)).toHaveLength(0);
});
