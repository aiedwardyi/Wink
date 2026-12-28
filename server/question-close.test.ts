import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

import { AskHold } from "./ask-hold.ts";
import { askUserRequestSchema, closedAskNotes, memberClosedAskNotes, postAskUser, type AskUserDeps } from "./ask-user.ts";
import { createBotChatRoutes } from "./bot-chat-routes.ts";
import { createGroupRoutes } from "./group-routes.ts";
import { messageDatabase } from "./message-db.ts";
import { Store, type BotRecord } from "./store.ts";
import { answerPrefix, askStates, scanQuestion } from "../shared/open-question.ts";

function harness(otherWriter?: AskUserDeps<BotRecord>["otherWriter"]) {
  const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
  const bot = store.createBot({ name: "Ada" });
  const hold = new AskHold(() => Boolean(store.bot(bot.id)?.busy));
  const notifyQuestion = vi.fn();
  const patchMessage = vi.fn(store.patchMessage.bind(store));
  const deps: AskUserDeps<BotRecord> = {
    bot: (id) => store.bot(id),
    conversation: (botId, threadId) => store.conversationForBot(botId, threadId),
    appendMessage: (threadId, message) => store.appendMessage(threadId, message),
    activePath: (threadId) => store.activePath(threadId),
    patchMessage,
    cancelHeld: (botId, threadId, question) => hold.cancel(botId, threadId, question),
    otherChatCards: (botId, threadId) => store.otherChatCards(botId, threadId),
    directThrough: bot => store.activeLeaf(bot.threadId),
    otherWriter,
    alertThread: (_bot, threadId) => threadId,
    notifyQuestion,
    whenSettled: (botId, threadId, post, question) => hold.whenSettled(botId, threadId, post, question),
  };
  const ask = (question: string, close = false, threadId = bot.threadId, answer?: string) => postAskUser(deps,
    askUserRequestSchema.parse({ fromBotId: bot.id, fromThreadId: threadId, question, choices: ["Yes", "No"], close, answer }));
  return { store, bot, hold, ask, notifyQuestion, patchMessage };
}

describe("close question", () => {
  it("removes the open card after a typed answer through the persisted card patch", () => {
    const h = harness();
    h.ask("Ship it?");
    h.store.appendMessage(h.bot.threadId, { role: "user", kind: "text", text: "Use staging first." });
    expect(scanQuestion(h.store.activePath(h.bot.threadId))).not.toBeNull();
    expect(h.ask("Ship it?", true, h.bot.threadId, "Use staging first.")).toEqual({ status: 200, body: { closed: true } });
    expect(scanQuestion(h.store.activePath(h.bot.threadId))).toBeNull();
    expect(h.patchMessage).toHaveBeenCalledWith(h.bot.threadId, expect.any(String), {
      card: expect.objectContaining({ answered: "Answered in chat" }),
    });
    expect(h.notifyQuestion).toHaveBeenCalledTimes(1);
  });

  it("records the one message holding the words a close names, never one another card holds", () => {
    const h = harness();
    h.ask("Ship it?");
    const path = () => h.store.activePath(h.bot.threadId);
    const card = path().at(-1)!;
    const typed = h.store.appendMessage(h.bot.threadId, { role: "user", kind: "text", text: "Use  staging first." });
    h.ask("Which region?");
    const region = path().at(-1)!;
    h.store.appendMessage(h.bot.threadId, { role: "user", kind: "text", text: "Use staging", answersCard: region.id });
    h.store.appendMessage(h.bot.threadId, { role: "user", kind: "text", text: `${answerPrefix(region)}Use staging, EU` });
    h.store.appendMessage(h.bot.threadId, { role: "bot", kind: "text", text: "Noted." });
    expect(h.ask("Ship it?", true, h.bot.threadId, "Use staging")).toMatchObject({ body: { closed: true } });
    expect(path().find((m) => m.id === card.id)?.card).toMatchObject({ answered: "Answered in chat", answeredBy: typed.id });
  });

  it.each([
    ["names no words", undefined, true, /^answer required/],
    ["comes before the person typed since the card", "Before the card.", false, /^no message/],
  ])("refuses a close that %s and keeps the card open", (_name, answer, typed, error) => {
    const h = harness();
    h.store.appendMessage(h.bot.threadId, { role: "user", kind: "text", text: "Before the card." });
    h.ask("Ship it?");
    if (typed) h.store.appendMessage(h.bot.threadId, { role: "user", kind: "text", text: "Use staging first." });
    expect(h.ask("Ship it?", true, h.bot.threadId, answer)).toEqual({ status: 400, body: { error: expect.stringMatching(error) } });
    expect(h.patchMessage).not.toHaveBeenCalled();
    expect(scanQuestion(h.store.activePath(h.bot.threadId))?.card?.subtitle).toBe("Ship it?");
  });

  it.each([[{ answered: "Yes" }, "answered"], [{ dismissed: true }, "dismissed"]] as const)("leaves a settled card unchanged: %j", (patch, settled) => {
    const h = harness();
    h.ask("Ship it?");
    const card = h.store.activePath(h.bot.threadId).at(-1)!;
    h.store.patchMessage(h.bot.threadId, card.id, { card: { ...card.card!, ...patch } });
    const before = h.store.activePath(h.bot.threadId);
    expect(h.ask("Ship it?", true)).toEqual({ status: 200, body: { closed: false, settled } });
    expect(h.patchMessage).not.toHaveBeenCalled();
    expect(h.store.activePath(h.bot.threadId)).toEqual(before);
  });

  it.each([["Yes", ["Yes", "No"]], ["Use staging first.", []]])("reports a card answered in chat (%s) as settled, not missing", (reply, options) => {
    const h = harness();
    h.store.appendMessage(h.bot.threadId, { role: "bot", kind: "options", card: { title: "Q", subtitle: "Ship it?", options, askUser: true, staysOpen: true } });
    h.store.appendMessage(h.bot.threadId, { role: "user", kind: "text", text: reply });
    expect(h.ask("Ship it?", true)).toEqual({ status: 200, body: { closed: false, settled: "answered" } });
    expect(h.ask("Never asked", true)).toEqual({ status: 200, body: { closed: false } });
    expect(h.patchMessage).not.toHaveBeenCalled();
  });

  it("closes once and leaves other questions open", () => {
    const h = harness();
    h.ask("Ship it?");
    h.ask("Which region?");
    h.store.appendMessage(h.bot.threadId, { role: "user", kind: "text", text: "Ship it." });
    expect(h.ask(" Ship it? ", true, h.bot.threadId, "Ship it.")).toMatchObject({ body: { closed: true } });
    expect(h.ask("Ship it?", true)).toMatchObject({ body: { closed: false, settled: "answered" } });
    expect(scanQuestion(h.store.activePath(h.bot.threadId))?.card?.subtitle).toBe("Which region?");
    expect(h.patchMessage).toHaveBeenCalledTimes(1);
  });

  it("cancels only the matching held question before it can post or alert", () => {
    const h = harness();
    h.store.setActivity(h.bot.id, "working", h.bot.threadId);
    h.ask("Ship it?");
    h.ask("Which region?");
    expect(h.ask("Ship it?", true)).toMatchObject({ body: { closed: true } });
    h.hold.flush();
    expect(h.store.activePath(h.bot.threadId).filter((m) => m.card?.askUser).map((m) => m.card?.subtitle)).toEqual(["Which region?"]);
    expect(h.notifyQuestion).toHaveBeenCalledTimes(1);
  });

  it("closes only its own room card and refuses a foreign thread", () => {
    const h = harness();
    const peer = h.store.createBot({ name: "Grace" });
    const room = h.store.createGroup("Review", [h.bot.id, peer.id]);
    h.ask("Ship it?", false, room.threadId);
    h.store.appendMessage(room.threadId, { role: "bot", kind: "options", from: { botId: peer.id, name: peer.name, color: peer.color },
      card: { title: "Question", subtitle: "Ship it?", options: ["Yes"], askUser: true, staysOpen: true } });
    h.store.appendMessage(room.threadId, { role: "user", kind: "text", text: "Ship it." });
    expect(h.ask("Ship it?", true, room.threadId, "Ship it.")).toMatchObject({ body: { closed: true } });
    expect(scanQuestion(h.store.activePath(room.threadId))?.from?.botId).toBe(peer.id);
    expect(h.ask("Ship it?", true, peer.threadId)).toMatchObject({ status: 403 });
  });

  it("never closes a native approval or creates a question when nothing matches", () => {
    const h = harness();
    h.store.appendMessage(h.bot.threadId, { role: "bot", kind: "options",
      card: { title: "Approval", subtitle: "Ship it?", options: ["Yes"], requestId: "approval" } });
    const before = h.store.activePath(h.bot.threadId);
    expect(h.ask("Ship it?", true)).toMatchObject({ body: { closed: false } });
    expect(h.patchMessage).not.toHaveBeenCalled();
    expect(h.store.activePath(h.bot.threadId)).toEqual(before);
  });
});

describe("typed answer to one open card", () => {
  it("nudges the bot at one open card with choices, and typing alone keeps it open", () => {
    const h = harness();
    h.ask("Ship it?");
    const typed = h.store.appendMessage(h.bot.threadId, { role: "user", kind: "text", text: "Use staging first." });
    const [note] = closedAskNotes(h.store.activePath(h.bot.threadId), typed.text!, typed.id);
    expect(note).toContain('"Ship it?"');
    expect(note).toContain("ask_user close:true");
    expect(scanQuestion(h.store.activePath(h.bot.threadId))?.card?.subtitle).toBe("Ship it?");
  });

  it.each([
    ["quotes and case", "“ship it?”", "Use staging first."],
    ["spacing and trailing punctuation", "  Ship   it ", "Use staging first."],
    ["answer words the person never typed", "Ship it?", "staging, then prod"],
  ])("closes on %s, recording the person's own message", (_name, question, answer) => {
    const h = harness();
    h.ask("Ship it?");
    const card = h.store.activePath(h.bot.threadId).at(-1)!;
    const typed = h.store.appendMessage(h.bot.threadId, { role: "user", kind: "text", text: "Use staging first." });
    expect(h.ask(question, true, h.bot.threadId, answer)).toEqual({ status: 200, body: { closed: true } });
    expect(h.store.activePath(h.bot.threadId).find((m) => m.id === card.id)?.card).toMatchObject({ answered: "Answered in chat", answeredBy: typed.id });
    expect(scanQuestion(h.store.activePath(h.bot.threadId))).toBeNull();
  });

  it("does the same for a room card", () => {
    const h = harness();
    const room = h.store.createGroup("Review", [h.bot.id]);
    h.ask("Ship it?", false, room.threadId);
    const card = h.store.activePath(room.threadId).find((m) => m.card?.askUser)!;
    const typed = h.store.appendMessage(room.threadId, { role: "user", kind: "text", text: "Use staging first." });
    expect(memberClosedAskNotes(h.store.activePath(room.threadId), h.bot.id)).toEqual([expect.stringContaining('"Ship it?"')]);
    expect(h.ask("ship it", true, room.threadId, "staging")).toMatchObject({ body: { closed: true } });
    expect(h.store.activePath(room.threadId).find((m) => m.id === card.id)?.card).toMatchObject({ answered: "Answered in chat", answeredBy: typed.id });
  });
});

describe("close picks one card", () => {
  it("closes only the card an exact title names, and none a loose title fits twice", () => {
    const h = harness();
    h.ask("Publish Guide.md?");
    h.ask("Publish guide.md?");
    const [upper, lower] = h.store.activePath(h.bot.threadId).filter((m) => m.card?.askUser);
    h.store.appendMessage(h.bot.threadId, { role: "user", kind: "text", text: "Publish the capitalized file only." });
    const waiting = () => [...askStates(h.store.activePath(h.bot.threadId))].filter(([, state]) => state.state === "waiting").map(([m]) => m.id);
    expect(h.ask("publish guide.md", true, h.bot.threadId, "Publish the capitalized file only.")).toMatchObject({ status: 400 });
    expect(waiting()).toEqual([upper!.id, lower!.id]);
    expect(h.ask("Publish Guide.md?", true, h.bot.threadId, "Publish the capitalized file only.")).toEqual({ status: 200, body: { closed: true } });
    expect(waiting()).toEqual([lower!.id]);
  });

  it.each([
    ["spacing around punctuation", "Which export format (PDF/CSV)?", "Which export format (PDF / CSV)?"],
    ["a full-width question mark", "배포를 지금 할까요?", "배포를 지금 할까요？"],
  ])("closes the only card past %s", (_name, asked, retyped) => {
    const h = harness();
    h.ask(asked);
    h.store.appendMessage(h.bot.threadId, { role: "user", kind: "text", text: "PDF please." });
    expect(h.ask(retyped, true, h.bot.threadId, "PDF please.")).toEqual({ status: 200, body: { closed: true } });
    expect(scanQuestion(h.store.activePath(h.bot.threadId))).toBeNull();
  });
});

it("keeps where a card was asked over a restart", () => {
  const { store, bot } = harness();
  const reply = store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "The stage is ready." });
  const card = { title: "Question", options: [], askUser: true as const, staysOpen: true as const };
  store.appendMessage(bot.threadId, { role: "bot", kind: "options", card: { ...card, subtitle: "Ship it?", replyId: reply.id } });
  store.appendMessage(bot.threadId, { role: "bot", kind: "options", card: { ...card, subtitle: "Which region?" } });
  const restarted = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
  expect(restarted.activePath(bot.threadId)).toEqual(store.activePath(bot.threadId));
  expect(scanQuestion(restarted.activePath(bot.threadId).slice(0, -1))?.card?.replyId).toBe(reply.id);
});

describe("a question of another chat", () => {
  const openIn = (store: Store, threadId: string) => scanQuestion(store.activePath(threadId))?.card?.subtitle;

  it("uses only the words that arrived after the other chat's question", () => {
    const h = harness();
    const room = h.store.createGroup("Travel", [h.bot.id]);
    const ask = "Which colour?";
    const now = Date.now();
    const say = (text: string, at: number) => h.store.appendMessage(h.bot.threadId, { role: "user", kind: "text", text, at });
    const close = (text: string) => h.ask(ask, true, h.bot.threadId, text);
    say("Use red", now + 600_000);
    h.store.appendMessage(room.threadId, { role: "bot", kind: "options", at: now + 300_000,
      card: { title: "Question", subtitle: ask, options: [], askUser: true, staysOpen: true } });
    expect.soft(close("Use red").status).toBe(400);
    expect.soft(openIn(h.store, room.threadId)).toBe(ask);
    say("Use blue", now);
    expect(close("Use blue")).toEqual({ status: 200, body: { closed: true } });
  });

  it("rejects earlier words the asking PC already saw on a fast clock", () => {
    const h = harness(() => "other");
    const room = h.store.createGroup("Travel", [h.bot.id]);
    h.store.appendMessage(h.bot.threadId, { role: "user", kind: "text", text: "Paint it green", at: Date.now() + 600_000 });
    h.store.appendMessage(h.bot.threadId, { role: "bot", kind: "text", text: "Done" });
    h.ask("Which paint?", false, room.threadId);
    expect(h.ask("Which paint?", true, h.bot.threadId, "Paint it green").status).toBe(400);
    expect(openIn(h.store, room.threadId)).toBe("Which paint?");
  });

  it("takes a later answer on the shared path when the asking PC runs fast", () => {
    const h = harness(() => "other");
    const room = h.store.createGroup("Travel", [h.bot.id]);
    const ask = "Which size?";
    const prior = h.store.appendMessage(h.bot.threadId, { role: "user", kind: "text", text: "Size six", at: 1 });
    h.store.appendMessage(h.bot.threadId, { role: "user", kind: "text", text: "Size five", at: 2, actedAt: 0 });
    h.store.appendMessage(h.bot.threadId, { role: "user", kind: "text", text: "Size seven", at: 2 });
    h.store.appendMessage(room.threadId, { role: "bot", kind: "options", at: 300_000,
      card: { title: "Question", subtitle: ask, options: [], askUser: true, staysOpen: true, directThrough: prior.id } });
    expect(h.ask(ask, true, h.bot.threadId, "Size six").status).toBe(400);
    expect(h.ask(ask, true, h.bot.threadId, "Size five").status).toBe(400);
    expect(h.ask(ask, true, h.bot.threadId, "Size seven")).toEqual({ status: 200, body: { closed: true } });
  });

  it("accepts words typed after a remote question but before it arrived", () => {
    const h = harness(() => "other");
    const room = h.store.createGroup("Travel", [h.bot.id]);
    const ask = "Which size?";
    const close = (text: string) => h.ask(ask, true, h.bot.threadId, text);
    const say = (text: string, at: number, actedAt?: number) => h.store.appendMessage(h.bot.threadId, { role: "user", kind: "text", text, at, actedAt });
    say("Small", 19);
    say("Medium", 20);
    say("Large", 21, 18);
    say("Size seven", 22);
    h.store.appendMessage(room.threadId, { role: "bot", kind: "options", at: 20,
      card: { title: "Question", subtitle: ask, options: [], askUser: true, staysOpen: true } });
    for (const text of ["Small", "Medium", "Large"]) expect(close(text).status).toBe(400);
    expect(close("Size seven")).toEqual({ status: 200, body: { closed: true } });
  });

  it("names a group's open question in the 1:1 and closes it from there", () => {
    const h = harness();
    const peer = h.store.createBot({ name: "Grace" });
    const room = h.store.createGroup("Review", [h.bot.id, peer.id]);
    h.ask("Ship it?", false, room.threadId);
    h.store.appendMessage(room.threadId, { role: "bot", kind: "options", from: { botId: peer.id, name: peer.name, color: peer.color },
      card: { title: "Question", subtitle: "Lunch?", options: [], askUser: true, staysOpen: true } });
    // a chat that is not loaded reads the same
    const cold = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
    expect(cold.otherChatCards(h.bot.id, h.bot.threadId)!.map(({ threadId, card, group }) => [threadId, card.card!.subtitle, group])).toEqual([[room.threadId, "Ship it?", "Review"]]);
    const said = h.store.appendMessage(h.bot.threadId, { role: "user", kind: "text", text: "We shipped it already." });
    const [note, ...more] = closedAskNotes(h.store.activePath(h.bot.threadId), said.text!, said.id, undefined, h.store.otherChatCards(h.bot.id, h.bot.threadId));
    expect(more).toEqual([]);
    expect(note).toContain('"Ship it?" (group Review)');
    expect(note).not.toContain("Lunch?");
    expect(h.ask("Ship it?", true, h.bot.threadId, "shipped it already")).toEqual({ status: 200, body: { closed: true } });
    const card = h.store.activePath(room.threadId).find((m) => m.card?.subtitle === "Ship it?")!.card!;
    expect(card.answered).toBe("Answered in chat");
    expect(card).not.toHaveProperty("answeredBy");
    expect(h.store.otherChatCards(h.bot.id, h.bot.threadId)).toEqual([]);
    expect(openIn(h.store, room.threadId)).toBe("Lunch?");
  });

  it("never says a question is not open while the other chats are still being read", () => {
    const h = harness();
    const room = h.store.createGroup("Review", [h.bot.id]);
    h.ask("Ship it?", false, room.threadId);
    h.ask("Lunch?");
    h.store.appendMessage(h.bot.threadId, { role: "user", kind: "text", text: "We shipped it, and soup." });
    messageDatabase().exec("INSERT INTO ask_rows_unfilled VALUES (1)");
    expect(h.store.otherChatCards(h.bot.id, h.bot.threadId)).toBeUndefined();
    expect(h.ask("Ship it?", true, h.bot.threadId, "shipped it")).toMatchObject({ status: 409, body: { error: expect.stringContaining("still being read") } });
    expect(h.ask("Lunch?", true, h.bot.threadId, "soup")).toEqual({ status: 200, body: { closed: true } });
    // answered here says nothing about the same question elsewhere
    h.ask("Ship it?");
    h.store.appendMessage(h.bot.threadId, { role: "user", kind: "text", text: "Yes" });
    expect(h.ask("Ship it?", true, h.bot.threadId, "Yes")).toMatchObject({ status: 409 });
    messageDatabase().exec("DELETE FROM ask_rows_unfilled");
    expect(h.ask("Ship it?", true, h.bot.threadId, "shipped it")).toEqual({ status: 200, body: { closed: true } });
  });

  it("closes a 1:1 question from a group, which never reads it", () => {
    const h = harness();
    const room = h.store.createGroup("Review", [h.bot.id]);
    h.ask("Ship it?");
    h.store.appendMessage(room.threadId, { role: "user", kind: "text", text: "We shipped it." });
    expect(memberClosedAskNotes(h.store.activePath(room.threadId), h.bot.id)).toEqual([]);
    expect(h.ask("Ship it?", true, room.threadId, "shipped it")).toEqual({ status: 200, body: { closed: true } });
    expect(openIn(h.store, h.bot.threadId)).toBeUndefined();
  });

  it("closes one question: this chat's own, else the only other chat's, and none when several have it", () => {
    const h = harness();
    const [north, south] = ["North", "South"].map((name) => h.store.createGroup(name, [h.bot.id])!);
    const words = "North only. Keep South on hold.";
    h.ask("Ready to send?", false, north!.threadId);
    h.ask("Ready to send?", false, south!.threadId);
    h.store.appendMessage(h.bot.threadId, { role: "user", kind: "text", text: words });
    const close = () => h.ask("Ready to send?", true, h.bot.threadId, words);
    expect(close()).toEqual({ status: 400, body: { error: expect.stringMatching(/^2 of your other chats have that question open \(group South.*; group North.*\): ask which one, or close it from inside that chat$/) } });
    expect(h.patchMessage).not.toHaveBeenCalled();
    h.ask("Ready to send?");
    h.store.appendMessage(h.bot.threadId, { role: "user", kind: "text", text: words });
    expect(close()).toEqual({ status: 200, body: { closed: true } });
    expect([h.bot, north!, south!].map(({ threadId }) => openIn(h.store, threadId))).toEqual([undefined, "Ready to send?", "Ready to send?"]);
    h.store.appendMessage(south!.threadId, { role: "user", kind: "text", text: "Not yet." });
    expect(h.ask("Ready to send?", true, south!.threadId, "Not yet.")).toEqual({ status: 200, body: { closed: true } });
    expect(openIn(h.store, north!.threadId)).toBe("Ready to send?");
    expect(close()).toEqual({ status: 200, body: { closed: true } });
    expect(openIn(h.store, north!.threadId)).toBeUndefined();
  });

  it("never takes a line that does not hold the words", () => {
    const h = harness();
    const room = h.store.createGroup("Travel", [h.bot.id]);
    h.ask("Cancel flight?", false, room.threadId);
    h.store.appendMessage(h.bot.threadId, { role: "user", kind: "text", text: "Please check the weather." });
    expect(h.ask("Cancel flight?", true, h.bot.threadId, "Yes, cancel it.")).toEqual({ status: 400, body: { error: expect.stringMatching(/^answer required/) } });
    expect(h.patchMessage).not.toHaveBeenCalled();
    expect(openIn(h.store, room.threadId)).toBe("Cancel flight?");
  });

  it.each([
    ["Yes", "Yesterday I checked the forecast.", "Yes, book it."],
    ["No", "North needs more time.", "No."],
    ["No", "No\u0301ra needs more time.", "For South: No."],
    ["No", "No-one replied yet.", "No, thanks."],
    ["1", "1,000 is too much.", "Just 1, please."],
    ["can", "I can’t say yet.", "We (can) go."],
    ["예", "예약은 내가 할게.", "예, 보내요."],
    ["예", "그건 예약팀이 처리해요.", "남쪽은 ‘예’로 해 주세요."],
    ["👍", "Please check the weather.", "ok👍"],
  ])("never hears %s inside another word", (words, other, answer) => {
    const h = harness();
    const room = h.store.createGroup("South", [h.bot.id]);
    h.ask("Book South?", false, room.threadId);
    h.store.appendMessage(h.bot.threadId, { role: "user", kind: "text", text: other });
    expect(h.ask("Book South?", true, h.bot.threadId, words)).toEqual({ status: 400, body: { error: expect.stringMatching(/^answer required/) } });
    expect(openIn(h.store, room.threadId)).toBe("Book South?");
    h.store.appendMessage(h.bot.threadId, { role: "user", kind: "text", text: answer });
    expect(h.ask("Book South?", true, h.bot.threadId, words)).toEqual({ status: 200, body: { closed: true } });
    expect(openIn(h.store, room.threadId)).toBeUndefined();
  });

  it.each([
    ["a typed choice", ["Yes", "No"], "Yes", 1],
    ["words to a question without choices", [], "North only. Keep South on hold.", 1],
    ["words its bot closed it on", ["Yes", "No"], "North only. Keep South on hold.", 1],
    ["a tap", ["Yes", "No"], "Yes", 1],
    ["a typed choice, with two others open", ["Yes", "No"], "Yes", 2],
  ])("lets %s settle this chat's own copy and no other chat's", (name, options, words, others) => {
    const h = harness();
    const [north, ...rest] = ["North", "South", "East"].slice(0, others + 1).map((title) => h.store.createGroup(title, [h.bot.id])!);
    const ask = (threadId: string) => h.store.appendMessage(threadId, { role: "bot", kind: "options", from: { botId: h.bot.id, name: h.bot.name, color: h.bot.color },
      at: Date.now() - 1, card: { title: "Question", subtitle: "Ready to send?", options, askUser: true, staysOpen: true } });
    for (const { threadId } of rest) ask(threadId);
    const own = ask(north!.threadId);
    h.store.appendMessage(north!.threadId, { role: "user", kind: "text", text: words, ...(name === "a tap" && { answersCard: own.id }) });
    const close = (answer: string) => h.ask("Ready to send?", true, north!.threadId, answer);
    if (name === "words its bot closed it on") expect(close(words)).toEqual({ status: 200, body: { closed: true } });
    expect(openIn(h.store, north!.threadId)).toBeUndefined();
    expect(close(words)).toEqual({ status: 200, body: { closed: false, settled: "answered" } });
    expect(rest.map(({ threadId }) => openIn(h.store, threadId))).toEqual(rest.map(() => "Ready to send?"));
    if (others > 1) return;
    h.store.appendMessage(north!.threadId, { role: "user", kind: "text", text: "South can go too." });
    expect(close("South can go too")).toEqual({ status: 200, body: { closed: true } });
    expect(openIn(h.store, rest[0]!.threadId)).toBeUndefined();
  });

  it.each([
    ["another question of this chat", false, ["Yes", "No"], "Yes", "Yes"],
    ["another member's question", true, ["Yes", "No"], "Yes", "Yes"],
    ["a question without choices", false, [], "Yes", "Yes"],
    ["a question its bot closed on it", false, ["Received", "Not yet"], "Yes", "Yes"],
    ["a question its bot closed on it, when the words come back quoted", false, ["Received", "Not yet"], "Yes", "> Yes"],
    ["a question its bot closed on it, below a quote", false, ["Received", "Not yet"], "> Did you receive the draft?\n\nYes", "Yes"],
    ["a question another member closed on part of it", true, ["Received", "Not yet"], "Yes, the blue one.", "Yes"],
  ])("never takes the line that answered %s", (name, member, options, line, words) => {
    const h = harness();
    const [here, south] = ["Here", "South"].map((title) => h.store.createGroup(title, [h.bot.id])!);
    const other = h.store.createBot({ name: "Bea" });
    h.ask("Publish the draft?", false, south!.threadId);
    const asked = h.store.appendMessage(here!.threadId, { role: "bot", kind: "options", at: Date.now() - 1, from: { botId: member ? other.id : h.bot.id, name: "Bea", color: h.bot.color },
      card: { title: "Question", subtitle: "Did you receive the draft?", options, askUser: true, staysOpen: true } });
    const type = (text: string) => h.store.appendMessage(here!.threadId, { role: "user", kind: "text", text });
    const close = () => h.ask("Publish the draft?", true, here!.threadId, words);
    const said = type(line);
    if (name.includes("member closed")) h.store.patchMessage(here!.threadId, asked.id, { card: { ...asked.card!, answered: "Answered in chat", answeredBy: said.id } });
    else if (name.includes("closed")) expect(h.ask("Did you receive the draft?", true, here!.threadId, "Yes")).toEqual({ status: 200, body: { closed: true } });
    expect(close()).toEqual({ status: 400, body: { error: expect.stringMatching(/^answer required/) } });
    expect(openIn(h.store, south!.threadId)).toBe("Publish the draft?");
    type("Yes, publish it too.");
    expect(close()).toEqual({ status: 200, body: { closed: true } });
    expect(openIn(h.store, south!.threadId)).toBeUndefined();
  });

  it.each([
    ["quoted", "> Did North say Yes?\n\nNo."],
    ["pasted", '<pasted_content id="1">\nYes, publish.\n</pasted_content>\nWhat do you think?'],
    ["attached", '<attached-file path="C:\\notes\\Yes.md" name="Yes.md" />\nRead this first.'],
    ["showed in a code block", "What does this print?\n```\nYes\n```"],
    ["showed in an indented code block", "What does this print?\n\n  ```text\n  Yes\n  ```"],
    ["pasted in a line of their own", "Old reply:\nYes, publish the draft.\nIs that still so?", [[11, 34]] as [number, number][]],
    ["pasted twice", "Yes or Yes?", [[0, 3], [7, 10]] as [number, number][]],
    ["quoted around a pasted link", "> https://example.org/reviews/482 says Yes, publish the draft.\n\nIs this still current?", [[2, 33]] as [number, number][]],
    ["pasted with half a code block", '<pasted-text index="1">\nYes, publish the draft.\n```json\n{\n</pasted-text>\n\nSummarize this.'],
  ])("never takes words the person only %s", (name, line, pasted?: [number, number][]) => {
    const h = harness();
    const room = h.store.createGroup("South", [h.bot.id]);
    h.ask("Publish the draft?", false, room.threadId);
    h.ask("Did North say Yes?");
    const type = (text: string) => h.store.appendMessage(h.bot.threadId, { role: "user", kind: "text", text, pasted });
    type(line);
    if (name === "quoted") expect(h.ask("Did North say Yes?", true, h.bot.threadId, "No.")).toMatchObject({ status: 200 });
    expect(h.ask("Publish the draft?", true, h.bot.threadId, "Yes")).toEqual({ status: 400, body: { error: expect.stringMatching(/^answer required/) } });
    expect(openIn(h.store, room.threadId)).toBe("Publish the draft?");
    type(`${line}\n\nAnd yes: Yes, publish it.`);
    expect(h.ask("Publish the draft?", true, h.bot.threadId, "Yes, publish it")).toEqual({ status: 200, body: { closed: true } });
  });

  it("keeps the other chat's question when its words answered two questions here", () => {
    const h = harness();
    const room = h.store.createGroup("South", [h.bot.id]);
    h.ask("Ready to send?", false, room.threadId);
    for (const question of ["Did the proof arrive?", "Ready to send?"]) {
      h.ask(question);
      h.store.appendMessage(h.bot.threadId, { role: "user", kind: "text", text: "Yes" });
    }
    expect(h.ask("Ready to send?", true, h.bot.threadId, "Yes")).toEqual({ status: 200, body: { closed: false, settled: "answered" } });
    expect(openIn(h.store, room.threadId)).toBe("Ready to send?");
  });

  it("takes no line that stood there when the question came, in the same millisecond too", () => {
    const h = harness();
    const room = h.store.createGroup("South", [h.bot.id]);
    h.store.appendMessage(h.bot.threadId, { role: "user", kind: "text", text: "Yes, I received the draft." });
    h.ask("Publish the draft?", false, room.threadId);
    const card = h.store.activePath(room.threadId).at(-1)!;
    h.store.activePath(h.bot.threadId).at(-1)!.at = card.at;
    expect(h.ask("Publish the draft?", true, h.bot.threadId, "Yes")).toMatchObject({ status: 400 });
    expect(openIn(h.store, room.threadId)).toBe("Publish the draft?");
  });

  it("takes only words the person sent after the question", () => {
    const h = harness();
    const room = h.store.createGroup("Review", [h.bot.id]);
    h.store.appendMessage(h.bot.threadId, { role: "user", kind: "text", text: "We shipped it.", at: Date.now() - 1_000 });
    h.ask("Ship it?", false, room.threadId);
    expect(h.ask("Ship it?", true, h.bot.threadId, "We shipped it.")).toMatchObject({ status: 400 });
    expect(openIn(h.store, room.threadId)).toBe("Ship it?");
  });
});

describe("stale question taps", () => {
  const call = async (route: (req: IncomingMessage, res: ServerResponse, m: RegExpMatchArray) => Promise<void>, owner: string, id: string, body: unknown) => {
    const req = Readable.from([JSON.stringify(body)]) as unknown as IncomingMessage;
    const res = { writeHead: vi.fn(), end: vi.fn() };
    await route(req, res as unknown as ServerResponse, ["", owner, id] as RegExpMatchArray);
    return { status: res.writeHead.mock.calls[0][0], body: JSON.parse(res.end.mock.calls[0][0]) };
  };

  it("refuses a second answer to a closed card, older or docked, and keeps the open one answerable", async () => {
    const h = harness();
    const routes = createBotChatRoutes({ store: h.store, clientMessage: (m: unknown) => m } as unknown as Parameters<typeof createBotChatRoutes>[0]);
    h.ask("Ship it?");
    h.ask("Which region?");
    const [older, newer] = h.store.activePath(h.bot.threadId).filter((m) => m.card?.askUser);
    h.store.appendMessage(h.bot.threadId, { role: "user", kind: "text", text: "Staging first, then prod." });
    expect(h.ask("Ship it?", true, h.bot.threadId, "Staging first, then prod.")).toMatchObject({ body: { closed: true } });
    const stale = await call(routes.patchCard, h.bot.id, older!.id, { answered: "Yes" });
    expect(stale).toMatchObject({ status: 409, body: { message: { id: older!.id, card: { answered: "Answered in chat" } } } });
    expect(h.store.activePath(h.bot.threadId).find((m) => m.id === older!.id)?.card?.answered).toBe("Answered in chat");
    expect(await call(routes.patchCard, h.bot.id, newer!.id, { answered: "No" })).toMatchObject({ status: 200 });
    expect(await call(routes.patchCard, h.bot.id, newer!.id, { answered: "Yes" })).toMatchObject({ status: 409 });
  });

  it("refuses a stale tap on a room card", async () => {
    const h = harness();
    const room = h.store.createGroup("Review", [h.bot.id]);
    const routes = createGroupRoutes({ store: h.store, clientMessage: (m: unknown) => m } as unknown as Parameters<typeof createGroupRoutes>[0]);
    h.ask("Ship it?", false, room.threadId);
    const card = h.store.activePath(room.threadId).find((m) => m.card?.askUser)!;
    h.store.appendMessage(room.threadId, { role: "user", kind: "text", text: "Ship it." });
    expect(h.ask("Ship it?", true, room.threadId, "Ship it.")).toMatchObject({ body: { closed: true } });
    expect(await call(routes.patchCard, room.id, card.id, { answered: "Yes" })).toMatchObject({ status: 409 });
    expect(await call(routes.patchCard, room.id, card.id, { dismissed: true })).toMatchObject({ status: 200 });
  });
});

describe("default report and question rules", () => {
  it.each(["ALWAYS_REPLY_INSTRUCTIONS", "DETAILED_REPLY_INSTRUCTIONS"])("includes both rules in %s", (name) => {
    const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
    const start = source.indexOf("const ALWAYS_REPLY_FUNCTIONAL_INSTRUCTIONS =");
    const constants = source.slice(start, source.indexOf("const CORPUS_SEARCH_INSTRUCTIONS =", start));
    const prompt = runInNewContext(`${constants}\n${name}`) as string;
    expect(prompt).toContain("every finished deliverable and every item waiting on the user");
    expect(prompt).toContain("picture or clickable link");
    expect(prompt).toContain("skipped, cut, left for them to do by hand, or failed");
    expect(prompt).toContain("If the user answers an open card in their own words, close the card.");
  });
});
