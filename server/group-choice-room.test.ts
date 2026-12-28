import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { Readable } from "node:stream";
import ts from "typescript";
import { afterEach, expect, it, vi } from "vitest";
import { answerText, askStates, shownAnswer } from "../shared/open-question.ts";
import { ownTyping } from "../shared/room-routing.ts";
import { askUserChoices } from "./ask-user.ts";
import { createGroupRoutes } from "./group-routes.ts";
import { groupResponders } from "./group-responders.ts";
import { replaceThread } from "./message-db.ts";
import { closeAsksDb, configureRoomAsks, type HostedGroup } from "./rooms/asks.ts";
import { addPerson, appendRoomEntry, closeRoomsDb, createRoom, recentRoomEntries, roomEntry } from "./rooms/db.ts";
import { doorEntry } from "./rooms/door-streams.ts";
import { roomFile, saveRoomFile } from "./rooms/files.ts";
import { taggedQuestion } from "./rooms/question-replies.ts";
import { addJoinedEntries, closeJoinedDb, saveJoined, saveMyRoomBot, setJoinedState, type JoinedEntry } from "./rooms/joined.ts";
import { MyRoomBotTurns, type MyRoomBotDeps } from "./rooms/my-room-bots.ts";
import { hostSend, hostedSend, teamBotSend } from "./rooms/send.ts";
import { addTeamBot } from "./rooms/team-bots.ts";
import { WINDOW_ENTRIES } from "./rooms/windows.ts";
import { SendSequencer } from "./send-idempotency.ts";
import { stoppedReplies } from "./stopped-reply.ts";
import { Store, mentionedBots, roomResponders, type Message } from "./store.ts";
import { laterUserAnswer } from "../shared/chat-options.ts";
import { ownLineDeps } from "./testing/own-lines.ts";

// Load the same production declarations as group-turns.test.ts.
const index = ts.createSourceFile("index.ts", readFileSync(join(import.meta.dirname, "index.ts"), "utf8").replace(/\r\n/g, "\n"), ts.ScriptTarget.Latest, true);
function load(name: string, deps: Record<string, unknown>) {
  deps = { ...ownLineDeps(deps), ...deps };
  const node = index.statements.find(s => ts.isFunctionDeclaration(s) && s.name?.text === name);
  const code = ts.transpileModule(node!.getText(index), { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;
  return new Function(...Object.keys(deps), code + "\nreturn " + name)(...Object.values(deps));
}

function waitingCards(rows: readonly Message[]): string[] {
  return [...askStates(rows)].flatMap(([card, state]) => state.state === "waiting" ? [card.id] : []);
}

function fixture(names = ["Unit1", "Unit2", "Unit3"], steer = vi.fn(async () => true)) {
  const store = new Store(() => ({ instanceId: "fake", model: "m" }));
  const members = names.map(name => store.patchBot(store.createBot().id, { name })!);
  const group = store.createGroup("test", members.map(b => b.id));
  const { id, threadId } = group;
  const rule = (lead: number | "everyone" | "mentions") => store.patchGroup(id, {
    defaultResponder: typeof lead === "number" ? { kind: "member", botId: members[lead]!.id } : { kind: lead },
  });
  rule(0);
  const rows = () => store.messagesFor(threadId);
  const from = (i: number) => ({ botId: members[i]!.id, name: members[i]!.name, color: "blue" });
  const card = (i: number, subtitle: string, options = ["Yes", "No"]) => store.appendMessage(threadId, {
    role: "bot", kind: "options", from: from(i), card: { title: "Q", subtitle, options, askUser: true, staysOpen: true },
  });
  const queue = new Map<string, Promise<void>>();
  const calls: string[] = [];
  const recorded: string[] = [];
  const nop = () => { };
  const startGroupTurn = load("startGroupTurn", {
    store, hostSend, peopleOnlyRoom: () => false, roomSetupPending: () => false, rootForStart: () => null, noteTalked: nop,
    mentionedBots, roomResponders, groupResponders, taggedQuestion, councilQuestion: () => false, resumePaneWakes: nop, taskPacketForWrite: () => null,
    seedTaskResumePacket: ({ text }: { text: string }) => { recorded.push(text); return { instructionId: "i" }; }, persistTaskPacket: nop,
    beginGroupTurnOperation: () => ({ cancelled: false, instructionId: "i" }), finishGroupTurnOperation: nop,
    groupQueues: queue, roomTurnStillAssigned: load("roomTurnStillAssigned", { store }),
    runGroupMemberTurn: async (_group: string, _thread: string, botId: string) => { calls.push(store.bot(botId)!.name); return true; },
  });
  const syncSettled = vi.fn(async () => {});
  const routes = createGroupRoutes({
    syncSettled,
    store, groupIsWorking: () => false, userName: () => "host", sendSequencer: new SendSequencer(),
    checkedGroupResponder: load("checkedGroupResponder", {}),
    instanceForBot: () => ({ adapter: { capabilities: { queueing: true }, steer } }),
    resolveReplyTarget: load("resolveReplyTarget", { store, roomFile }), startGroupTurn, clientMessage: (row: Message) => row,
    publicGroupState: (g: object) => g, groupWithThread: (g: object) => g, broadcast: nop,
  } as unknown as Parameters<typeof createGroupRoutes>[0]);
  const response = async (route: "patchCard" | "postMessage" | "switchTask", body: object, subid = "") => {
    const req = Readable.from([JSON.stringify(body)]) as unknown as IncomingMessage;
    const res = { writeHead: vi.fn(), end: vi.fn() };
    const match = ["", id, subid] as RegExpMatchArray;
    try {
      if (route === "switchTask") await routes.switchTask(res as unknown as ServerResponse, match, new URL("http://localhost/?messages=0"));
      else await routes[route](req, res as unknown as ServerResponse, match);
      await queue.get(id);
      return { status: res.writeHead.mock.calls[0][0] as number, body: JSON.parse(res.end.mock.calls[0][0]) };
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (status) return { status, body: {} };
      throw error;
    }
  };
  const request = async (...args: Parameters<typeof response>) => (await response(...args)).status;
  const post = (text: string, extra: object = {}) => request("postMessage", { text, threadId, ...extra });
  const tap = async (q: Message, choice = "Yes") => {
    const text = answerText(rows(), q, choice);
    expect(await post(text, { cardId: q.id, answered: choice })).toBe(202);
    return rows().findLast(m => m.role === "user")!;
  };
  const settle = (q: Message, choice = "Yes") => routes.settleQuestion(store.group(id)!, q.id, { choice });
  return { store, members, group, threadId, rows, card, from, calls, recorded, response, request, post, tap, settle, rule, steer, syncSettled };
}

it.each([["hello", 202], ["changed", 409]] as const)("checks a send that arrived during catch-up before posting %s", async (text, status) => {
  const f = fixture();
  const sendId = "group-send-000001";
  f.syncSettled.mockImplementationOnce(async () => {
    f.store.appendMessage(f.threadId, { role: "user", kind: "text", sendId, text: "hello" });
  });
  expect(await f.post(text, { sendId })).toBe(status);
  expect(f.rows().filter(row => row.sendId === sendId)).toMatchObject([{ text: "hello" }]);
  expect(f.calls).toEqual([]);
});

it.each([false, true])("answers with the member shown at Send even if another window picked a different one (working: %s)", async (working) => {
  const f = fixture(["Ada", "Maple"]);
  const responder = { kind: "member", botId: f.from(0).botId };
  f.rule(1);
  if (working) f.store.patchGroup(f.group.id, { busyBotId: f.from(1).botId });
  const line = { responder, sendId: "seen-before-pick-1" };
  expect(await f.post("First", line)).toBe(202);
  expect(await f.post("First", line)).toBe(202);
  expect(f.calls).toEqual(["Ada"]);
  expect(f.steer).not.toHaveBeenCalled();
  expect(f.rows().find(row => row.sendId === line.sendId)?.askedBy).toBe(responder.botId);
  expect(f.store.group(f.group.id)?.defaultResponder).toEqual({ kind: "member", botId: f.from(1).botId });
});

it("keeps everyone and mentions for their own line, then uses the current choice for an older sender", async () => {
  const f = fixture(["Ada", "Maple"]);
  expect(await f.post("Quiet", { responder: { kind: "mentions" } })).toBe(202);
  expect(f.calls).toEqual([]);
  expect(await f.post("Both", { responder: { kind: "everyone" } })).toBe(202);
  expect(f.calls).toEqual(["Ada", "Maple"]);
  expect(await f.post("Old window")).toBe(202);
  expect(f.calls).toEqual(["Ada", "Maple", "Ada"]);
});

it("still gives a mention, a reply and a question their own responder", async () => {
  const f = fixture(["Ada", "Maple", "Sam"]);
  const responder = { kind: "member", botId: f.from(1).botId };
  const quoted = f.store.appendMessage(f.threadId, { role: "bot", kind: "text", text: "Earlier", from: f.from(2) });
  expect(await f.post("@Sam read this", { responder })).toBe(202);
  expect(await f.post("And this", { responder, replyToId: quoted.id })).toBe(202);
  const q = f.card(2, "Ready?");
  expect(await f.post("Yes", { responder, questionId: q.id })).toBe(202);
  expect(f.calls).toEqual(["Sam", "Sam", "Sam"]);
});

it("does not send to a member who left or give the line to their replacement", async () => {
  const f = fixture(["Ada", "Maple", "Sam"]);
  const responder = { kind: "member", botId: f.from(1).botId };
  f.store.patchGroup(f.group.id, { memberIds: [f.from(0).botId, f.from(2).botId] });
  expect(await f.post("Private", { responder })).toBe(400);
  expect(f.calls).toEqual([]);
  expect(f.rows()).toEqual([]);
});

it.each([false, true])("keeps an active pick before words completing an archived name (reply: %s)", async (reply) => {
  const f = fixture(["QA", "QA review", "Lead"]);
  f.rule("mentions");
  f.store.patchBot(f.members[1]!.id, { hidden: true });
  const line = f.store.appendMessage(f.threadId, { role: "bot", kind: "text", text: "Earlier", from: f.from(2) });
  const mentionIds = [f.members[0]!.id];
  expect(await f.post("@QA review this", { mentionIds, replyToId: reply ? line.id : undefined })).toBe(202);
  expect(f.calls).toEqual(["QA"]);
  expect(f.rows().some(m => m.tool?.name.includes("archived"))).toBe(false);
  f.rule("everyone");
  expect(await f.post("@QA review this")).toBe(202);
  expect(f.calls).toEqual(["QA"]);
  expect(f.rows().filter(m => m.tool?.name.includes("archived"))).toHaveLength(1);
});

it.each([
  ["Sam", "Sam Lee", "@Sam Lee has the figures"],
  ["Sam", "Sam-Lee", "@Sam-Lee has the figures"],
  ["봄", "봄이", "@봄이 숫자를 봐 줘"],
  ["봄", "봄 이", "@봄 이 숫자를 봐 줘"],
])("asks the picked %s, not %s, when the words after the pick complete the longer name", async (name, longer, line) => {
  const f = fixture([name, longer, "Lead"]);
  f.rule("mentions");
  const asked = async (text: string, ...picks: number[]) => {
    expect(await f.post(text, { mentionIds: picks.map((at) => f.members[at]!.id) })).toBe(202);
    return f.calls.splice(0);
  };
  expect(await asked(line, 0)).toEqual([name]);
  expect(await asked(line)).toEqual([longer]);
  expect(await asked(line, 1)).toEqual([longer]);
  expect(await asked(`@${name} ${line}`, 0)).toEqual([name, longer]);
  expect(await asked(`@${name} ${line}`, 0, 0)).toEqual([name]);
});

it.each([false, true])("broadcasts a picked @everyone before words completing an archived name (reply: %s)", async (reply) => {
  const f = fixture(["QA", "everyone review", "Lead"]);
  f.rule("mentions");
  f.store.patchBot(f.members[1]!.id, { hidden: true });
  const line = f.store.appendMessage(f.threadId, { role: "bot", kind: "text", text: "Earlier", from: f.from(2) });
  const text = "@everyone review this";
  expect(await f.post(text, { mentionIds: ["__everyone__"], replyToId: reply ? line.id : undefined })).toBe(202);
  expect(f.calls).toEqual(["QA", "Lead"]);
  expect(f.rows().some(m => m.tool?.name.includes("archived"))).toBe(false);
  f.rule("everyone");
  expect(await f.post(text, { mentionIds: [] })).toBe(202);
  expect(f.calls).toEqual(["QA", "Lead"]);
  expect(f.rows().filter(m => m.tool?.name.includes("archived"))).toHaveLength(1);
});

it.each([false, true])("routes a legacy broadcast overlapping an archived name before Reply (reply: %s)", async (reply) => {
  const f = fixture(["QA", "everyone review", "Lead"]);
  f.rule("mentions");
  f.store.patchBot(f.members[1]!.id, { hidden: true });
  const line = f.store.appendMessage(f.threadId, { role: "bot", kind: "text", text: "Earlier", from: f.from(2) });
  expect(await f.post("@everyone review this", { replyToId: reply ? line.id : undefined })).toBe(202);
  expect(f.calls).toEqual(["QA", "Lead"]);
  expect(f.rows().filter(m => m.tool?.name.includes("archived"))).toHaveLength(1);
});

const longChoice = "Keep ".repeat(39) + "this plan and put the rest on hold";

it.each(["", "K"])("accepts a choice cut at 200 characters (prefix: %s)", async (prefix) => {
  const f = fixture();
  const raw = prefix + longChoice;
  const options = askUserChoices([raw, "No"]);
  const ask = f.card(1, "Proceed?", options);
  const row = await f.tap(ask, options[0]!);
  expect(options[0]).toBe(raw.slice(0, 200).trimEnd());
  expect(row.text).toBe(options[0]);
  expect(waitingCards(f.rows())).toEqual([]);
  expect(f.calls).toEqual(["Unit2"]);
});

it.each([false, true])("accepts a stored choice cut at a space with its exact quote (legacy: %s)", async (legacy) => {
  const f = fixture();
  const label = longChoice.slice(0, 200);
  const ask = f.card(1, "Proceed?", [label, "No"]);
  const newer = f.card(2, "Continue?");
  const extra = legacy ? { cardId: ask.id } : { cardId: ask.id, answered: label };
  if (legacy) expect(await f.request("patchCard", { answered: label }, ask.id)).toBe(200);
  expect(await f.post(`Re: “Other?”\n${label}`, extra)).toBe(400);
  expect(await f.post("No", { cardId: ask.id, answered: "No " })).toBe(400);
  expect(await f.post(longChoice, { cardId: ask.id, answered: longChoice })).toBe(400);
  expect(await f.post(answerText(f.rows(), ask, label), extra)).toBe(202);
  expect(f.rows().filter(m => m.role === "user")).toMatchObject([{ answersCard: ask.id }]);
  expect(f.store.row(f.threadId, ask.id)?.card?.answered).toBe(label.trimEnd());
  expect(waitingCards(f.rows())).toEqual([newer.id]);
  expect(f.calls).toEqual(["Unit2"]);
});

it("publishes the chosen card to older peers after its linked reply, even with identical prompts", async () => {
  const f = fixture();
  const first = f.card(0, "Ready?"), second = f.card(1, "Ready?");
  const published: Message[] = [];
  f.store.onChange(change => {
    if (change.type === "message" || change.type === "message.patch") published.push(change.message);
  });
  const line = await f.tap(first);
  // A quote-only reader attributes the reply to the last matching subtitle.
  expect(published).toMatchObject([line, { id: first.id, card: { answered: "Yes" } }]);
  expect(waitingCards(f.rows())).toEqual([second.id]);
  expect(await f.request("patchCard", { answered: "No" }, first.id)).toBe(409);
  expect(f.calls).toEqual(["Unit1"]);
});

it("keeps the saved choice in a cold search window when neither page contains its answer", async () => {
  const f = fixture();
  const ask = f.card(0, "Ship it?");
  const fill = (count: number) => {
    for (let i = 0; i < count; i++) f.store.appendMessage(f.threadId, { role: "bot", kind: "text", text: "Update" });
  };
  fill(500);
  const answer = await f.tap(ask);
  fill(250);
  const cold = new Store(() => ({ instanceId: "fake", model: "m" }));
  const jump = cold.storedWindow(f.threadId, ask.id, 200)!.messages;
  const tail = cold.messagesFor(f.threadId).slice(-200);
  expect([...jump, ...tail].some(row => row.id === answer.id)).toBe(false);
  expect(askStates(jump).get(jump[0]!)).toMatchObject({ state: "answered", reply: "Yes" });
  expect(f.calls).toEqual(["Unit1"]);
});

it("answers a synced question outside the active path and honors its linked answer on another branch", async () => {
  const f = fixture();
  const root = f.store.appendMessage(f.threadId, { role: "user", kind: "text", text: "Start" });
  const ask = f.card(1, "Ready?");
  const sibling = f.store.appendMessage(f.threadId, { role: "bot", kind: "options", parentId: root.id,
    from: f.from(2), card: { ...ask.card!, subtitle: "Continue?" } });
  expect(waitingCards(f.store.activePath(f.threadId))).toEqual([sibling.id]);
  expect(waitingCards(f.rows())).toEqual([ask.id, sibling.id]);
  const answer = await f.tap(ask);
  f.store.appendMessage(f.threadId, { role: "bot", kind: "text", parentId: ask.id, text: "Synced" });
  expect(f.store.activePath(f.threadId).some(row => row.id === answer.id)).toBe(false);
  expect(waitingCards(f.store.activePath(f.threadId))).toEqual([]);
  // A peer may have synced just the linked row so far. It still blocks a second answer.
  f.store.patchMessage(f.threadId, ask.id, { card: ask.card });
  expect(waitingCards(f.store.activePath(f.threadId))).toEqual([ask.id]);
  expect(await f.post("No", { cardId: ask.id, answered: "No" })).toBe(409);
  expect(await f.request("patchCard", { dismissed: true }, ask.id)).toBe(409);
  expect(f.rows().filter(m => m.answersCard === ask.id)).toEqual([answer]);
  expect(waitingCards(f.rows())).toEqual([sibling.id]);
  expect(f.calls).toEqual(["Unit2"]);
});

it("returns the settled question and any linked answer to a stale room tap", async () => {
  const f = fixture();
  const ask = f.card(1, "Ready?");
  const stale = (cardId: string) => f.response("postMessage", { threadId: f.threadId, text: "Yes", cardId, answered: "Yes" });
  expect(await f.request("patchCard", { dismissed: true }, ask.id)).toBe(200);
  expect(await stale(ask.id)).toMatchObject({ status: 409, body: { message: { id: ask.id, card: { dismissed: true } } } });
  const next = f.card(2, "Continue?");
  const answer = await f.tap(next, "No");
  expect(await stale(next.id)).toMatchObject({ status: 409, body: { message: { id: next.id }, answer: { id: answer.id, answersCard: next.id } } });
  expect(f.calls).toEqual(["Unit3"]);
});

it("validates a legacy choice PATCH but commits only the linked POST", async () => {
  const f = fixture();
  const ask = f.card(1, "Notify @everyone?");
  const newer = f.card(2, "Continue?");
  expect(await f.request("patchCard", { answered: "Yes" }, ask.id)).toBe(200);
  expect(waitingCards(f.rows())).toEqual([ask.id, newer.id]);
  expect(await f.request("patchCard", { answered: "Invalid" }, ask.id)).toBe(400);
  expect(await f.post("Invalid", { cardId: ask.id })).toBe(400);
  expect(await f.post("Re: “Other?”\nYes", { cardId: ask.id })).toBe(400);
  expect(await f.post(answerText(f.rows(), ask, "Yes"), { cardId: ask.id })).toBe(202);
  expect(waitingCards(f.rows())).toEqual([newer.id]);
  expect(await f.response("patchCard", { answered: "No" }, ask.id)).toMatchObject({
    status: 409, body: { message: { id: ask.id, card: { answered: "Yes" } }, answer: { answersCard: ask.id } },
  });
  expect(await f.post("No", { cardId: ask.id })).toBe(409);
  expect(f.calls).toEqual(["Unit2"]);
});

it("C0 explicit typed tag beats a reply, and a normal card tap reaches its asker", async () => {
  const f = fixture();
  const m = f.store.appendMessage(f.threadId, { role: "bot", kind: "text", text: "previous", from: f.from(0) });
  expect(await f.post("@Unit3 confirm", { replyToId: m.id })).toBe(202);
  await f.tap(f.card(1, "Ready?"));
  expect(f.calls).toEqual(["Unit3", "Unit2"]);
});
it("accepts one group choice after a task switch refused the previous attempt", async () => {
  const f = fixture();
  const other = f.store.createGroupTask(f.group.id, "second")!;
  expect(await f.request("switchTask", {}, f.threadId)).toBe(200);
  const q = f.card(1, "Ready?");
  expect(await f.request("patchCard", { answered: "Yes" }, q.id)).toBe(200);
  expect(waitingCards(f.rows())).toEqual([q.id]);
  expect(await f.request("switchTask", {}, other.threadId)).toBe(200);
  expect(await f.post("Yes", { cardId: q.id, answered: "Yes" })).toBe(409);
  const persisted = new Store(() => ({ instanceId: "fake", model: "m" })).messagesFor(f.threadId);
  expect(waitingCards(persisted)).toEqual([q.id]);
  expect(persisted.filter(row => row.role === "user")).toEqual([]);
  expect(f.calls).toEqual([]);
  expect(await f.request("switchTask", {}, f.threadId)).toBe(200);
  const sendId = "group-choice-000001";
  const winner = { cardId: q.id, answered: "No", sendId };
  const receipts = await Promise.all([f.post("No", winner), f.post("Yes", { cardId: q.id, answered: "Yes" })]);
  expect(receipts).toEqual([202, 409]);
  expect(await f.post("No", winner)).toBe(202);
  expect(f.calls).toEqual(["Unit2"]);
  const reloaded = new Store(() => ({ instanceId: "fake", model: "m" })).messagesFor(f.threadId);
  expect(reloaded.filter(row => row.role === "user")).toEqual([expect.objectContaining({ text: "No", answersCard: q.id })]);
  expect(waitingCards(reloaded)).toEqual([]);
  expect(await f.request("patchCard", { dismissed: true }, q.id)).toBe(409);
});

it("Q2 a tap answers only the selected card when two bots ask the same question", async () => {
  const f = fixture();
  const a = f.card(0, "Ready?"), b = f.card(1, "Ready?");
  expect(waitingCards(f.rows())).toEqual([a.id, b.id]);
  const row = await f.tap(a);
  expect(row.answersCard).toBe(a.id);
  expect(waitingCards(f.rows())).toEqual([b.id]);
  expect(f.calls).toEqual(["Unit1"]);
});
it("Q3 an automatically quoted @everyone in the question cannot fan out a Yes tap", async () => {
  const f = fixture();
  f.rule("mentions");
  const q = f.card(1, "Should I notify @everyone tomorrow?");
  f.card(2, "Anything else?");
  const row = await f.tap(q);
  expect(shownAnswer(row)).toBe("Yes");
  expect(f.calls).toEqual(["Unit2"]);
});

it("a group choice remains open when its asker is unavailable or its option is invalid", async () => {
  const f = fixture();
  const question = f.card(1, "Ready?");
  expect(await f.post("Skip", { cardId: question.id, answered: "Skip" })).toBe(400);
  f.store.patchBot(f.members[1]!.id, { hidden: true });
  expect(await f.post("Yes", { cardId: question.id, answered: "Yes" })).toBe(409);
  expect(waitingCards(f.rows())).toEqual([question.id]);
  expect(f.calls).toEqual([]);
  f.store.patchBot(f.members[1]!.id, { hidden: false });
  await f.tap(question);
  expect(f.calls).toEqual(["Unit2"]);
});

it("accepts only a typed answer when a question has no options field", async () => {
  const f = fixture();
  const question = f.card(1, "Which day?", []);
  Reflect.deleteProperty(question.card!, "options");
  expect(await f.post("Friday", { questionId: question.id })).toBe(202);
  expect(f.calls).toEqual(["Unit2"]);
});

it("refuses a tap on a question with no options field", async () => {
  const f = fixture();
  const question = f.card(1, "Which day?", []);
  Reflect.deleteProperty(question.card!, "options");
  expect(await f.request("patchCard", { answered: "Yes" }, question.id)).toBe(400);
  expect(await f.post("Yes", { cardId: question.id, answered: "Yes" })).toBe(400);
  expect(waitingCards(f.rows())).toEqual([question.id]);
});

it("gives a typed answer to the question it was written for, and refuses it once that one is closed", async () => {
  const f = fixture();
  const first = f.card(0, "Which color?", []), second = f.card(1, "Which day?", []);
  expect(await f.post("the blue one", { questionId: first.id })).toBe(202);
  expect(f.rows().filter((row) => row.role === "user")).toMatchObject([{ text: "the blue one", answersCard: first.id }]);
  expect(waitingCards(f.rows())).toEqual([second.id]);
  expect(f.calls).toEqual(["Unit1"]);
  expect(await f.response("postMessage", { text: "the red one", threadId: f.threadId, questionId: first.id })).toMatchObject({ status: 409, body: { message: { id: first.id } } });
  expect(f.rows().filter((row) => row.role === "user")).toHaveLength(1);
  // one in the asker's own words, beside its choices
  const third = f.card(2, "Which hall?");
  expect(await f.post("neither, ask me tomorrow", { questionId: third.id })).toBe(202);
  expect([waitingCards(f.rows()), f.calls]).toEqual([[second.id], ["Unit1", "Unit3"]]);
});

it("lets only the first of a tapped and a typed answer count, also while a busy bot takes the first", async () => {
  let read = (_: boolean) => {};
  const steer = vi.fn().mockImplementationOnce(() => new Promise<boolean>((resolve) => { read = resolve; })).mockResolvedValue(true);
  const f = fixture(["Unit1", "Unit2"], steer);
  const ask = f.card(0, "Ship it?");
  f.store.patchGroup(f.group.id, { busyBotId: f.members[0]!.id });
  const tapped = f.settle(ask);
  await vi.waitFor(() => expect(steer).toHaveBeenCalledTimes(1));
  const typed = f.post("No");
  await new Promise((resolve) => setImmediate(resolve));
  read(true);
  expect([(await tapped).status, await typed]).toEqual([202, 202]);
  expect(f.rows().filter((row) => row.role === "user").map((row) => row.text)).toEqual(["Yes", "No"]);
  expect(askStates(f.rows()).get(f.store.row(f.threadId, ask.id)!)).toMatchObject({ state: "answered", reply: "Yes" });
});

it("M2 an archived bot's explicit tag must not dispatch an unaddressed room", async () => {
  const f = fixture();
  f.rule("everyone");
  f.store.patchBot(f.members[1]!.id, { hidden: true });
  expect(await f.post("@Unit2 check this")).toBe(202);
  const warnings = f.rows().filter(m => m.tool?.name.includes("archived")).length;
  expect(warnings).toBe(1);
  expect(f.calls).toEqual([]);
  expect(await f.post("@Unit2 @Unit3 check this")).toBe(202);
  expect(f.calls).toEqual(["Unit3"]);
  expect(await f.post("@Unit2 @everyone check this")).toBe(202);
  expect(f.calls).toEqual(["Unit3", "Unit1", "Unit3"]);
});

// Real host log, mirror and joined DB. Only transport and engine boundaries are local doubles.
afterEach(() => {
  configureRoomAsks(null);
  closeJoinedDb();
  closeAsksDb();
  closeRoomsDb();
});
function paired() {
  const f = fixture(["Unit1"]);
  const roomId = createRoom("Test").id;
  const group = f.store.patchGroup(f.group.id, { hosted: { roomId }, defaultResponder: { kind: "mentions" } }) as HostedGroup;
  const owner = addPerson(roomId, "Seat1", ["Unit1"]);
  const other = addPerson(roomId, "Seat2", ["Unit1", "Seat1"]);
  const remote = addTeamBot(roomId, owner.id, "Unit2", "blue", ["Unit1", "Seat1", "Seat2"]);
  const people = [owner, other].map(({ id, name }) => ({ id, name }));
  configureRoomAsks({ store: f.store, hostName: () => "Host", instance: () => null, dispatch: vi.fn(), stopTurn: async () => { }, endSession: async () => { } });
  const me = people[0]!;
  saveJoined(roomId, "abcdefghijklmnop.wink.test", me, "wkg_" + "x".repeat(43));
  setJoinedState(roomId, { version: 1, roomName: "Test", host: "Host", me, people, bots: f.members, teamBots: [remote], instructions: "" });
  saveMyRoomBot(roomId, remote.id, "local-bot");
  const thread: Message[] = [];
  const starts: string[] = [];
  const posts: string[] = [];
  let busy = false;
  const deps: MyRoomBotDeps = {
    client: {
      botSend: async (_r, id, text, replyToId) => {
        posts.push(text);
        expect(id).toBe(remote.id);
        return { ok: true, value: doorEntry(teamBotSend(group, owner, remote, text, replyToId)) };
      }, botPicture: vi.fn(), file: vi.fn()
    },
    bot: () => ({ id: "local-bot", name: "Test" }), busy: () => busy, hasTask: () => true, createTask: () => ({ threadId: "job" }),
    startTurn: async (_b, _t, prompt) => { starts.push(prompt); }, readOnlyTurns: () => true, messagesFor: () => thread,
    changed: () => { }, interrupt: vi.fn(async () => { }),
  };
  const turns = new MyRoomBotTurns(deps);
  const put = (entry: JoinedEntry) => { addJoinedEntries(roomId, [entry], entry.seq); return entry; };
  const hostLine = (text: string) => put(doorEntry(hostSend(group, text).entry));
  const drain = () => new Promise<void>(resolve => setImmediate(resolve));
  return {
    ...f, group, owner, other, remote, people, thread, starts, posts, turns, roomId, put, hostLine, drain,
    latest: () => recentRoomEntries(roomId, 1).at(-1)!, setBusy: (b: boolean) => { busy = b; }
  };
}

it.each([false, true])("keeps the host's paste marks on the local row only (steering: %s)", async (steering) => {
  const f = paired();
  f.rule(0);
  if (steering) {
    f.store.patchBot(f.members[0]!.id, { busy: true });
    f.store.patchGroup(f.group.id, { busyBotId: f.members[0]!.id });
  }
  const text = "review this paragraph";
  const send = { sendId: "room-send-paste-0001", pasted: [[7, text.length]] };
  expect(await f.post(text, send)).toBe(202);
  expect(await f.post(text, send)).toBe(202);
  expect(f.rows().filter((row) => row.sendId === send.sendId)).toMatchObject([{ text, ...send }]);
  expect(f.latest().text).toBe(text);
  expect(f.latest()).not.toHaveProperty("pasted");
  if (steering) expect(f.steer.mock.calls[0]).toContain(text);
});

it.each<[string, (f: ReturnType<typeof fixture>) => Promise<unknown>, boolean]>([
  ["a tapped choice", (f) => f.tap(f.card(0, "When?", ["09:00", "10:00"]), "09:00"), false],
  ["a choice from another PC", (f) => f.settle(f.card(0, "When?", ["09:00", "10:00"]), "09:00"), false],
  ["a picked reply", (f) => {
    const offer = f.store.appendMessage(f.threadId, { role: "bot", kind: "text", from: f.from(0), text: "Who draws it?\n\n1. Let @Unit3 draw\n2. I draw it" });
    return f.post("I draw it", { replyToId: offer.id, answered: "I draw it" });
  }, false],
  ["an own answer", (f) => f.post("09:00", { questionId: f.card(0, "When?", ["09:00", "10:00"]).id }), true],
  ["a typed line", (f) => f.post("Wake me at nine"), true],
])("knows whether the person typed it: %s", async (_road, say, typed) => {
  const f = fixture();
  await say(f);
  expect(ownTyping(f.rows().findLast((row) => row.role === "user")!)).toBe(typed);
});

it.each([false, true])("routes a hosted choice to its asker (steering: %s)", async (steering) => {
  const f = paired();
  const asker = f.members[0]!;
  const card = f.card(0, "Can @Unit2 confirm this?");
  f.card(0, "One more question?");
  if (steering) {
    f.store.patchBot(asker.id, { busy: true });
    f.store.patchGroup(f.group.id, { busyBotId: asker.id });
  }
  const row = await f.tap(card);
  expect(row).toMatchObject({ answersCard: card.id, askedBy: asker.id, ...(steering ? { steered: true } : {}) });
  expect(f.store.row(f.threadId, card.id)?.card?.answered).toBe("Yes");
  expect(f.steer).toHaveBeenCalledTimes(steering ? 1 : 0);
  expect(f.calls).toEqual(steering ? [] : ["Unit1"]);
  f.turns.heard(f.roomId, f.put(doorEntry(f.latest())));
  await f.drain();
  expect(f.starts).toEqual([]);
});

it.each(["on this PC", "while its bot works", "on their other PC"])("sends the room only the answer to an older question (%s)", async (where) => {
  const f = paired();
  const asker = f.members[0]!;
  const card = f.card(0, "Which hall did the mayor pick?");
  f.card(0, "One more question?");
  const steering = where === "while its bot works";
  if (steering) {
    f.store.patchBot(asker.id, { busy: true });
    f.store.patchGroup(f.group.id, { busyBotId: asker.id });
  }
  if (where === "on their other PC") expect(await f.settle(card)).toMatchObject({ status: 202 });
  else await f.tap(card);
  const text = "Re: “Which hall did the mayor pick?”\nYes";
  expect(f.rows().findLast((row) => row.role === "user")).toMatchObject({ text, answersCard: card.id });
  expect(f.latest()).toMatchObject({ text: "Yes", typed: "" });
  expect(doorEntry(f.latest()).text).toBe("Yes");
  expect(f.recorded).toEqual(steering ? [] : ["Yes"]);
  if (steering) expect(JSON.stringify(f.steer.mock.calls[0])).toContain("Which hall did the mayor pick?");
});

it("reads an answer an older version stored with its question as the answer alone", async () => {
  const f = paired();
  const card = f.card(0, "Which hall did the mayor pick?");
  const text = "Re: “Which hall did the mayor pick?”\nYes";
  const store = (answersCard?: string) => {
    const entry = appendRoomEntry(f.roomId, { author: { kind: "host", id: "host", name: "Host" }, text });
    f.store.appendMessage(f.threadId, { role: "user", kind: "text", text, author: entry.author, roomEntryId: entry.id, answersCard });
    return entry.id;
  };
  const [old, own] = [store(card.id), store()];
  expect(roomEntry(f.roomId, old)!.text).toBe("Yes");
  expect(recentRoomEntries(f.roomId, 2).map((entry) => doorEntry(entry).text)).toEqual(["Yes", text]);
  expect(roomEntry(f.roomId, own)!.text).toBe(text);
  expect(f.rows().findLast((row) => row.answersCard === card.id)!.text).toBe(text);
});

it("quotes an owner's answer to a busy bot without the question another bot asked", async () => {
  const f = fixture();
  const card = f.card(0, "Which hall did the mayor pick?");
  f.card(0, "One more question?");
  const answer = await f.tap(card);
  f.rule(1);
  f.store.patchBot(f.members[1]!.id, { busy: true });
  f.store.patchGroup(f.group.id, { busyBotId: f.members[1]!.id });
  expect(await f.post("@Unit2 go on with this", { replyToId: answer.id })).toBe(202);
  const prompt = JSON.stringify(f.steer.mock.calls[0]);
  expect(prompt).toContain("Yes");
  expect(prompt).not.toContain("Which hall did the mayor pick?");
});

it("leaves a line a person starts like an answer as they typed it", async () => {
  const f = paired();
  f.rule(0);
  f.card(0, "Ready?");
  const text = "Re: “Ready?”\nYes";
  expect(await f.post(text)).toBe(202);
  expect(f.latest().text).toBe(text);
  expect(f.recorded).toEqual([text]);
});

it("P2 host can reply to a teammate photo with or without a caption", async () => {
  const f = paired();
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgQIAffyRPwAAAABJRU5ErkJggg==", "base64");
  const req = Object.assign(Readable.from([png]), { headers: { "content-length": String(png.length) } });
  const file = await saveRoomFile(req as any, f.roomId, { owner: f.owner.id, name: "one.png", uploadId: "room-img-0123456789" });
  const statuses: number[] = [];
  const linked: boolean[] = [];
  for (const caption of ["Photo", ""]) {
    const { message, entry } = hostedSend(f.group, { kind: "person", id: f.owner.id }, caption, undefined, undefined, [file.id]);
    expect(f.store.row(f.threadId, message.id)?.roomFiles?.[0]?.id).toBe(file.id);
    statuses.push(await f.post("Got it", { replyToId: message.id }));
    linked.push(f.latest().replyToId === entry.id);
  }
  expect({ statuses, linked }).toEqual({ statuses: [202, 202], linked: [true, true] });
});
it.each([false, true])("J1 a joined bot keeps a stopped fragment local (provider ok: %s)", async (ok) => {
  const f = paired();
  const q = f.hostLine("@Unit2 draft a summary");
  f.turns.heard(f.roomId, q);
  await f.drain();
  expect(f.starts).toHaveLength(1);
  const stream = stoppedReplies((_id, row) => f.thread.push({ ...row, role: "bot", kind: "text", stopped: true, id: "s", at: 1 }));
  stream.observe({ type: "content.delta", threadId: "job", turnId: "t", streamKind: "assistant_text", delta: "The verdict is", provider: "fake" } as Parameters<typeof stream.observe>[0], () => undefined);
  await f.turns.stopMine(f.roomId);
  stream.observe({ type: "turn.completed", threadId: "job", turnId: "t", ok } as Parameters<typeof stream.observe>[0], () => "cancelled");
  expect(f.thread[0]?.stopped).toBe(true);
  await f.turns.settled("job", ok);
  expect(f.posts).toEqual(["Cancelled."]);
  expect(f.latest()).toMatchObject({ text: "Cancelled.", author: { kind: "bot", id: f.remote.id } });
  const next = f.hostLine("@Unit2 draft another summary");
  f.turns.heard(f.roomId, next);
  await f.drain();
  expect(f.starts).toHaveLength(2);
  f.thread.push({ id: "complete", at: 2, role: "bot", kind: "text", text: "The full summary." });
  await f.turns.settled("job", true);
  expect(f.posts).toEqual(["Cancelled.", "The full summary."]);
  expect(f.latest().replyToId).toBe(next.id);
});

it("does not publish saved text from a failed joined bot turn", async () => {
  const f = paired();
  const ask = f.hostLine("@Unit2 draft a summary");
  f.turns.heard(f.roomId, ask);
  await f.drain();
  f.thread.push({ id: "partial", at: 1, role: "bot", kind: "text", text: "I started the summary." });
  await f.turns.settled("job", false);
  expect(f.posts).toEqual(["Unit2 couldn't finish this."]);
  expect(f.turns.turn(f.roomId, f.remote.id)).toEqual({ error: "failed" });
});
it("C2 a plain reply to a joined bot starts it exactly once", async () => {
  const f = paired();
  const original = f.put(doorEntry(teamBotSend(f.group, f.owner, f.remote, "A report")));
  const line = f.rows().find(m => m.roomEntryId === original.id)!;
  expect(await f.post("Explain", { replyToId: line.id })).toBe(202);
  f.turns.heard(f.roomId, f.put(doorEntry(f.latest())));
  await f.drain();
  expect(f.starts).toHaveLength(1);
  await f.turns.settled("job", true);
});
it.each([0, WINDOW_ENTRIES + 1])("J3 queued bot still sees the line immediately before its ask after %i later rows", async (n) => {
  const f = paired();
  f.setBusy(true);
  f.hostLine("The answer is 407 crates");
  const question = f.hostLine("@Unit2 how many crates did I just say?");
  f.turns.heard(f.roomId, question);
  expect(f.turns.turn(f.roomId, f.remote.id)).toEqual({ waiting: true });
  for (let i = 0; i < n; i++)f.hostLine("Later update " + i);
  f.setBusy(false);
  f.turns.drain();
  await f.drain();
  expect(f.starts).toHaveLength(1);
  expect(f.starts[0]).toContain("how many crates");
  expect(f.starts[0]).not.toContain("Later update");
  await f.turns.settled("job", true);
  expect(f.starts[0]).toContain("407 crates");
});

it("L1 clearing an unread flag does not materialize any cold group history", async () => {
  const f = fixture(["Unit1"]);
  const { group, store } = f;
  const blockedThread = store.createGroupTask(group.id, "Waiting task")!.threadId;
  const waiting: Message = {
    id: "permission", at: 1, role: "bot", kind: "options",
    card: { title: "Permission", subtitle: "Allow this request?", options: ["Allow", "Deny"], requestId: "request" },
  };
  replaceThread(blockedThread, [waiting], waiting.id);
  const fresh = new Store(() => ({ instanceId: "fake", model: "m" }));
  fresh.patchGroup(group.id, { unread: true });
  const threads = fresh.groupTasks(group.id).map((task) => task.threadId);
  expect(threads.every((id) => !fresh.loaded(id))).toBe(true);
  const routes = createGroupRoutes({
    store: fresh, groupIsWorking: () => false, publicGroupState: (g: object) => g, broadcast: () => {},
  } as unknown as Parameters<typeof createGroupRoutes>[0]);
  const patch = async (body: object) => {
    const res = { writeHead: vi.fn(), end: vi.fn() };
    const req = Readable.from([JSON.stringify(body)]) as unknown as IncomingMessage;
    await routes.patch(req, res as unknown as ServerResponse, ["", group.id] as RegExpMatchArray);
    return res.writeHead.mock.calls[0][0];
  };
  expect(await patch({ unread: false })).toBe(200);
  expect(fresh.group(group.id)?.unread).toBe(false);
  expect(threads.every((id) => !fresh.loaded(id))).toBe(true);
  expect(await patch({ bulletin: "New bulletin" })).toBe(409);
});

it.each([false, true])("sends a numbered choice to the bot that offered it, whatever its words tag (while another works: %s)", async (busy) => {
  const f = fixture();
  if (busy) f.store.patchGroup(f.group.id, { busyBotId: f.members[0]!.id });
  f.steer.mockResolvedValue(false);
  const offer = f.store.appendMessage(f.threadId, { role: "bot", kind: "text", from: f.from(1), text: "Who draws it?\n\n1. Let @Unit3 draw\n2. I draw it" });
  const pick = "Let @Unit3 draw";
  expect(await f.post(pick, { replyToId: offer.id, answered: pick, mentionIds: [f.members[2]!.id] })).toBe(202);
  expect(f.calls).toEqual(["Unit2"]);
  const row = f.rows().findLast((message) => message.role === "user")!;
  expect(row).toMatchObject({ text: pick, answersCard: offer.id });
  expect(row.replyToId).toBeUndefined();
  // typed as a reply it goes there too, and keeps its quote
  expect(await f.post("I draw it", { replyToId: offer.id })).toBe(202);
  expect(f.calls).toEqual(["Unit2", "Unit2"]);
  expect(f.rows().findLast((message) => message.role === "user")!.replyToId).toBe(offer.id);
});

it("takes only the choices a message offers, and a bot that left no longer gets them", async () => {
  const f = fixture();
  const offer = f.store.appendMessage(f.threadId, { role: "bot", kind: "text", from: f.from(1), text: "Which one?\n\n1. Round\n2. Square" });
  expect(await f.post("Oval", { replyToId: offer.id, answered: "Oval" })).toBe(400);
  expect(await f.post("Round", { replyToId: offer.id, answered: "Square" })).toBe(400);
  expect(await f.post("Round", { answered: "Round" })).toBe(400);
  expect(f.calls).toEqual([]);
  f.store.patchBot(f.members[1]!.id, { hidden: true });
  expect(await f.post("Round", { replyToId: offer.id, answered: "Round" })).toBe(202);
  expect(f.calls).toEqual(["Unit1"]);
});

it.each([false, true])("sends a typed choice of the newest waiting list to the bot that offered it (while another works: %s)", async (busy) => {
  const f = fixture();
  const offer = (i: number, text: string) => f.store.appendMessage(f.threadId, { role: "bot", kind: "text", from: f.from(i), text });
  offer(2, "Which one?\n\n1. Round\n2. Oval");
  const list = offer(1, "Which one?\n\n1. Round\n2. Square");
  if (busy) f.store.patchGroup(f.group.id, { busyBotId: f.members[0]!.id });
  expect(await f.post("Round", { sendId: "typed-choice-0001" })).toBe(202);
  expect([f.calls, f.steer.mock.calls.length]).toEqual([["Unit2"], 0]);
  const row = f.rows().findLast((message) => message.role === "user")!;
  expect(row).toMatchObject({ text: "Round", answersCard: list.id });
  expect(row.replyToId).toBeUndefined();
  expect(laterUserAnswer(f.rows(), list.id)).toBe("Round");
  // sent again it is the same line, and the other list never reads as chosen
  expect(await f.post("Round", { sendId: "typed-choice-0001" })).toBe(202);
  expect(f.calls).toEqual(["Unit2"]);
  expect(laterUserAnswer(f.rows(), f.rows()[0]!.id)).toBe("");
});

it("guesses between two lists with the same choice only for a sender that cannot say which one it saw", async () => {
  const f = fixture();
  const offer = (i: number, text: string) => f.store.appendMessage(f.threadId, { role: "bot", kind: "text", from: f.from(i), text });
  offer(1, "Which picture?\n\n1. Round\n2. Square");
  const newer = offer(2, "Which table?\n\n1. Round\n2. Oval");
  expect(await f.post("Round", { sendId: "typed-choice-0001", sentAfterId: newer.id })).toBe(202);
  expect(f.calls).toEqual(["Unit1"]);
  const only = offer(2, "Which chair?\n\n1. Round\n2. Oval");
  expect(await f.post("Round", { sendId: "typed-choice-0002", sentAfterId: only.id })).toBe(202);
  expect(f.calls).toEqual(["Unit1", "Unit3"]);
});

it("shows a typed email address as the chosen one", async () => {
  const f = fixture();
  const list = f.store.appendMessage(f.threadId, { role: "bot", kind: "text", from: f.from(1), text: "Which address?\n\n1. team@example.org\n2. desk@example.org" });
  expect(await f.post("team@example.org")).toBe(202);
  expect(f.calls).toEqual(["Unit2"]);
  expect(laterUserAnswer(f.rows(), list.id)).toBe("team@example.org");
});

it("keeps a line that is no plain pick of a waiting list on its own way", async () => {
  const f = fixture();
  const list = () => f.store.appendMessage(f.threadId, { role: "bot", kind: "text", from: f.from(1), text: "Which one?\n\n1. Round\n2. @Unit3 decides" });
  list();
  expect(await f.post("Round", { mentionIds: [f.members[2]!.id] })).toBe(202);
  list();
  expect(await f.post("@Unit3 decides")).toBe(202);
  list();
  expect(await f.post("Neither")).toBe(202);
  expect(await f.post("Round")).toBe(202);
  expect(f.calls).toEqual(["Unit1", "Unit3", "Unit1", "Unit1"]);
  expect(f.rows().filter((message) => message.answersCard)).toEqual([]);
});

it.each([[true, "Already done"], [false, "Already done"], [true, "I check it"], [false, "I check it"]])("lets a name win over a quoted list the talk has left, and a tap over its own tag (picked: %s, after %j)", async (picked, first) => {
  const f = fixture();
  const list = f.store.appendMessage(f.threadId, { role: "bot", kind: "text", from: f.from(1), text: "Who checks it?\n\n1. @Unit3 please check\n2. I check it" });
  const words = "@Unit3 please check", mentionIds = picked ? [f.members[2]!.id] : undefined;
  await f.post(first);
  expect(await f.post(words, { replyToId: list.id, mentionIds })).toBe(202);
  expect(await f.post(words, { replyToId: list.id, mentionIds, answered: words })).toBe(202);
  expect(f.calls).toEqual([first === "I check it" ? "Unit2" : "Unit1", "Unit3", "Unit2"]);
});
