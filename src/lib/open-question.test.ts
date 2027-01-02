import { describe, expect, it } from "vitest";

import { anyChatNeedsYou, askUserStatus, canAnswerBotCard, chatMovedOn, chatNeedsYou, createCardAnswerGate, needsYou, openQuestion, pinnedQuestion, questionJumpId } from "./open-question";
import { initialState, reducer, type AppState, type Message } from "@/state/store";
import { offscreenLimit } from "../../server/chat-tail";
import { ANSWERED_IN_CHAT, answerText, askStates } from "../../shared/open-question";
import { closedAskNotes } from "../../server/ask-user";

let at = 0;
const ask = (id: string, card: Partial<NonNullable<Message["card"]>> = {}): Message => ({
  id,
  role: "bot",
  kind: "options",
  at: ++at,
  card: { title: "Your bot has a question", subtitle: `question ${id}`, options: ["Yes", "No"], askUser: true, ...card },
});
const typed = (id: string, text = "Yes please\nand more"): Message => ({ id, role: "user", kind: "text", at: ++at, text });

it("keeps an in-flight, queued or delivered answer locked through a snapshot", () => {
  const gate = createCardAnswerGate();
  const question = ask("q");
  const chat = { threadId: "t", messages: [question] };
  const tap = () => gate.claim(chat.threadId, question.id);
  expect(tap()).toBe(true);
  const stale = gate.beforeSnapshot();
  stale(chat, []);
  expect(tap()).toBe(false);
  gate.queued(chat.threadId, question.id, "held", () => {});
  stale(chat, []);
  expect(tap()).toBe(false);
  gate.beforeSnapshot()(chat, [{ queueId: "held" }]);
  expect(tap()).toBe(false);
  gate.beforeSnapshot()(chat, [{ queueId: "other", answersCard: question.id }]);
  expect(tap()).toBe(false);
  gate.beforeSnapshot()({ ...chat, messages: [question, { ...typed("reply", "Yes"), answersCard: question.id }] }, []);
  expect(tap()).toBe(false);
  gate.beforeSnapshot()(chat, []);
  expect(tap()).toBe(true);
});

const botText = (id: string): Message => ({ id, role: "bot", kind: "text", at: ++at, text: "Still working on the rest." });

it("clears the free-text pin and needs-you mark after typing on a revised version", () => {
  const original = { ...typed("original", "Plan dinner"), parentId: null };
  const question = { ...ask("q", { staysOpen: true, options: [] }), parentId: original.id };
  expect(pinnedQuestion({ messages: [original, question] })).toBe(question);
  const edit = { ...typed("edit", "Plan lunch"), parentId: null };
  const response = { ...botText("response"), parentId: edit.id };
  const next = { ...typed("next", "Make it tomorrow"), parentId: response.id };
  const chat = { messages: [original, question, edit, response, next], activeLeafId: next.id };
  expect({ pin: pinnedQuestion(chat), needsYou: chatNeedsYou(chat) }).toEqual({ pin: null, needsYou: false });
});

it("retires only the old free-text prompt on Retry and restores it with its version", () => {
  const original = { ...typed("original", "Plan dinner"), parentId: null };
  const choice = { ...ask("choice", { staysOpen: true }), parentId: original.id };
  const prompt = { ...ask("prompt", { staysOpen: true, options: [] }), parentId: choice.id };
  const retry = { ...typed("retry", original.text), parentId: null };
  const messages = [original, choice, prompt, retry];
  expect(needsYou({ messages, activeLeafId: retry.id }).questions).toEqual([choice]);
  expect(needsYou({ messages, activeLeafId: prompt.id }).questions).toEqual([choice, prompt]);
});

const paneNote = (id: string): Message => ({ id, role: "bot", kind: "note", at: ++at, text: "pane output" });
const peer = (id: string): Message => ({
  id,
  role: "user",
  kind: "text",
  at: ++at,
  text: "From a peer",
  from: { botId: "peer", name: "Peer", color: "blue" },
});
const activity = (id: string): Message => ({ id, role: "bot", kind: "activity", at: ++at, tool: { name: "Read file", ok: true } });
const quiz: Message = {
  id: "quiz",
  role: "bot",
  kind: "options",
  at: 0,
  card: { title: "What do you mostly want help with?", subtitle: "Pick one", options: ["Work", "Life"] },
};
const approval = (card: Partial<NonNullable<Message["card"]>> = {}): Message => ({
  id: "approval",
  role: "bot",
  kind: "options",
  at: ++at,
  card: { title: "Approval needed", subtitle: "rm -rf build", options: ["Allow", "Deny"], requestId: "r1", tool: "Bash", ...card },
});

it("only retires a tap lock for its own discarded delivery", () => {
  const gate = createCardAnswerGate();
  const question = ask("q", { staysOpen: true });
  const active = { ...typed("later", "Later"), parentId: question.id };
  const reply = { ...typed("reply", "Yes"), parentId: question.id, answersCard: question.id };
  const tap = (sendId: string) => gate.claim("t", question.id, { activeLeafId: active.id, messages: [question, active, { ...reply, sendId }] });
  expect(tap("older")).toBe(true);
  expect(tap("mine")).toBe(false);
  gate.accepted("t", question.id, "mine");
  expect(tap("older")).toBe(false);
  expect(tap("mine")).toBe(true);
  expect(tap("mine")).toBe(false);
});

it("switches the inline choice, pin, sidebar and tap gate on the same rows", () => {
  const lunch = { ...ask("lunch", { staysOpen: true, answered: "Yes" }), parentId: null };
  const dinner = { ...ask("dinner", { staysOpen: true, answered: "No" }), parentId: lunch.id };
  const yes = { ...typed("original", "Yes"), parentId: dinner.id, answersCard: lunch.id };
  const edit = { ...typed("edit", "No"), parentId: dinner.id, answersCard: lunch.id };
  const no = { ...typed("second", "No"), parentId: edit.id, answersCard: dinner.id };
  const messages = [lunch, dinner, yes, edit, no];
  for (const activeLeafId of [no.id, yes.id, no.id]) {
    const chat = { messages, activeLeafId };
    const restored = activeLeafId === yes.id;
    expect(askUserStatus(messages, lunch, activeLeafId)).toEqual({ state: "answered", reply: restored ? "Yes" : "No" });
    expect(askUserStatus(messages, dinner, activeLeafId).state).toBe(restored ? "waiting" : "answered");
    expect(pinnedQuestion(chat)).toBe(restored ? dinner : null);
    expect(chatNeedsYou(chat)).toBe(restored);
    expect(canAnswerBotCard(chat, dinner.id)).toBe(restored);
  }
});

it.each(["Decide later", "No"])("reads a typed Yes edited to %s without a card patch", text => {
  const question = ask("q", { staysOpen: true });
  const yes = { ...typed("yes", "Yes"), parentId: question.id };
  const edit = { ...typed("edit", text), parentId: question.id };
  const messages = [question, yes, edit];
  const chat = { messages, activeLeafId: edit.id };
  expect(askUserStatus(messages, question)).toEqual(text === "No" ? { state: "answered", reply: "No" } : { state: "waiting" });
  expect(canAnswerBotCard(chat, question.id)).toBe(text !== "No");
  expect(pinnedQuestion(chat)).toBe(text === "No" ? null : question);
  expect(askUserStatus(messages, question, yes.id)).toEqual({ state: "answered", reply: "Yes" });
});

it("keeps a patch until its named source is known to be on the inactive version", () => {
  const question = ask("q", { staysOpen: true, answered: "Answered in chat", answeredBy: "source" });
  const active = { ...typed("later", "Later"), parentId: question.id };
  const other = { ...typed("other", "Yes"), parentId: question.id, answersCard: question.id };
  const chat = { messages: [question, active, other], activeLeafId: active.id, hasMore: true };
  expect(canAnswerBotCard(chat, question.id)).toBe(false);
  const source = { ...typed("source", "Booked"), parentId: other.id };
  expect(canAnswerBotCard({ ...chat, messages: [...chat.messages, source] }, question.id)).toBe(true);
});

describe("open ask_user question", () => {
  it("is open until the person sends a message, and the typed reply answers it", () => {
    const question = ask("q1");
    expect(openQuestion({ messages: [typed("u0"), question] })).toBe(question);
    const reply = typed("u1");
    const thread = [typed("u0"), question, reply];
    expect(openQuestion({ messages: thread })).toBeNull();
    expect(askUserStatus(thread, question)).toEqual({ state: "answered", reply: "Yes please" });
  });

  it("is closed by a tapped choice, which persists answered rather than dismissed", () => {
    const tapped = ask("q1", { answered: "No" });
    expect(openQuestion({ messages: [tapped] })).toBeNull();
    expect(askUserStatus([tapped], tapped)).toEqual({ state: "answered", reply: "No" });
  });

  it("stays open through pane notes, peer messages, bot progress and tool runs", () => {
    const question = ask("q1");
    const thread = [question, botText("b1"), paneNote("n1"), peer("p1"), activity("a1")];
    expect(openQuestion({ messages: thread })).toBe(question);
    expect(askUserStatus(thread, question)).toEqual({ state: "waiting" });
  });

  it("is closed by dismissing it", () => {
    const dismissed = ask("q1", { dismissed: true });
    expect(openQuestion({ messages: [dismissed] })).toBeNull();
    expect(askUserStatus([dismissed], dismissed)).toEqual({ state: "dismissed" });
  });

  it("is superseded by a newer question, and a dismissed newer one leaves nothing open", () => {
    const older = ask("q1");
    const newer = ask("q2");
    expect(openQuestion({ messages: [older, botText("b1"), newer] })).toBe(newer);
    expect(askUserStatus([older, botText("b1"), newer], older)).toEqual({ state: "superseded" });
    expect(openQuestion({ messages: [older, ask("q3", { dismissed: true })] })).toBeNull();
  });

  it("never treats the first-run quiz or a live provider question as an ask_user card", () => {
    expect(openQuestion({ messages: [quiz] })).toBeNull();
    expect(chatNeedsYou({ messages: [quiz] })).toBe(false);
    const native = ask("q1", { requestId: "native-1", askUser: undefined });
    expect(openQuestion({ messages: [native] })).toBeNull();
  });

  it("makes the row glow for an open approval or engine question, not for a settled one", () => {
    expect(chatNeedsYou({ messages: [approval(), typed("u1")] })).toBe(true);
    expect(chatNeedsYou({ messages: [approval({ answered: "allow" })] })).toBe(false);
    expect(chatNeedsYou({ messages: [approval({ dismissed: true })] })).toBe(false);
    expect(chatNeedsYou({ messages: [ask("q1")] })).toBe(true);
    expect(chatNeedsYou({ messages: [ask("q1"), typed("u1")] })).toBe(false);
    expect(chatNeedsYou({ messages: [] })).toBe(false);
  });

  it("pins the open question unless an open approval on the shown branch holds the composer", () => {
    const question = ask("q1");
    expect(pinnedQuestion({ messages: [question] })).toBe(question);
    expect(pinnedQuestion({ messages: [question, approval()] })).toBeNull();
    expect(pinnedQuestion({ messages: [question, approval({ answered: "allow" })] })).toBe(question);
    expect(pinnedQuestion({ messages: [question, approval()] }, [question])).toBe(question);
    expect(pinnedQuestion({ messages: [question, ask("q2", { requestId: "native-1", askUser: undefined })] })).toBe(question);
    expect(pinnedQuestion({ messages: [question, typed("u1")] })).toBeNull();
  });

  it("memoizes per message array so rows stay cheap", () => {
    const thread = [ask("q1")];
    expect(needsYou({ messages: thread })).toBe(needsYou({ messages: thread }));
    expect(needsYou({ messages: [...thread] })).not.toBe(needsYou({ messages: thread }));
  });

  it("lets a hiding control know when another chat needs the person", () => {
    const chats = [
      { id: "open", messages: [ask("q1")] },
      { id: "quiet", messages: [typed("u1")] },
      { id: "archived", hidden: true, messages: [ask("q2")] },
    ];
    expect(anyChatNeedsYou(chats)).toBe(true);
    expect(anyChatNeedsYou(chats, "open")).toBe(false);
  });
});

describe("an ask_user card that stays open", () => {
  const live = (id: string, card: Partial<NonNullable<Message["card"]>> = {}) => ask(id, { staysOpen: true, ...card });

  it("stays live while the person types past a card with choices", () => {
    const question = live("q1");
    const thread = [question, typed("u1", "what's for lunch?")];
    expect(openQuestion({ messages: thread })).toBe(question);
    expect(askUserStatus(thread, question)).toEqual({ state: "waiting" });
  });

  it("is answered by typing only while pinned without choices", () => {
    const question = live("q1", { options: [] });
    const thread = [question, typed("u1", "Friday")];
    expect(openQuestion({ messages: thread })).toBeNull();
    expect(askUserStatus(thread, question)).toEqual({ state: "answered", reply: "Friday" });
  });

  it("keeps an older different question live behind a newer one, and pins the next once one is answered", () => {
    const older = live("q1");
    const newer = live("q2");
    expect(askUserStatus([older, typed("u1", "hm"), newer], older)).toEqual({ state: "waiting" });
    expect(pinnedQuestion({ messages: [older, newer] })).toBe(newer);
    const answered = { ...newer, card: { ...newer.card!, answered: "Yes" } };
    expect(pinnedQuestion({ messages: [older, answered] })).toBe(older);
    expect(pinnedQuestion({ messages: [{ ...older, card: { ...older.card!, dismissed: true } }, answered] })).toBeNull();
  });

  it("reads an older card's quoted answer as its own, leaving the newer one waiting", () => {
    const older = live("q1");
    const newer = live("q2", { options: [] });
    const after = [older, newer, typed("u1", "Re: “question q1”\nNo")];
    expect(askUserStatus(after, older)).toEqual({ state: "answered", reply: "No" });
    expect(askUserStatus(after, newer)).toEqual({ state: "waiting" });
  });

  it("closes only when asked again word for word", () => {
    const older = live("q1");
    const again = live("q2", { subtitle: "question q1" });
    expect(askUserStatus([older, again], older)).toEqual({ state: "askedAgain" });
    expect(openQuestion({ messages: [older, again] })).toBe(again);
  });

  it("keeps one wording asked for two people as two questions", () => {
    const [older, newer, again] = [["q1", "e1"], ["q2", "e2"], ["q3", "e1"]].map(([id, joinedAsk]) => ({ ...live(id!, { subtitle: "What time?" }), joinedAsk }));
    const states = (messages: Message[]) => messages.map((card) => askUserStatus(messages, card).state);
    expect(states([older!, newer!])).toEqual(["waiting", "waiting"]);
    expect(states([older!, newer!, again!])).toEqual(["askedAgain", "waiting", "waiting"]);
    expect([newer!, again!].map((next) => answerText([older!, next], older!, "19:00"))).toEqual(["19:00", "Re: “What time?”\n19:00"]);
  });
});

describe("a chat read back past the page it opened with", () => {
  it("pins and glows only from the opened page, while the older card still reads waiting in place", () => {
    const old = ask("q-old", { staysOpen: true });
    const messages = [old, typed("u0"), botText("b1")];
    const chat = { messages, pageHead: "u0" };
    expect(pinnedQuestion(chat)).toBeNull();
    expect(chatNeedsYou(chat)).toBe(false);
    expect(askUserStatus(messages, old)).toEqual({ state: "waiting" });
    expect(chatNeedsYou({ messages })).toBe(true);
  });

  it("reads every row once the page head is gone", () => {
    expect(chatNeedsYou({ messages: [ask("q-old", { staysOpen: true }), typed("u0")], pageHead: "replaced" })).toBe(true);
  });

  it("glows for an approval or engine question above the opened page only when the chat came with it", () => {
    for (const request of [approval(), ask("q1", { requestId: "native-1", askUser: undefined })]) {
      const chat = { messages: [request, typed("u0"), botText("b1")], hasMore: true, pageHead: "u0" };
      expect(needsYou(chat)).toMatchObject({ question: null, request: false });
      expect(needsYou({ ...chat, earlierRequests: [request] })).toMatchObject({ question: null, request: true });
    }
  });
});

describe("the chat moving on from a question", () => {
  it("counts only what lands after it, and nothing for a question that is not in the chat", () => {
    const question = ask("q1", { staysOpen: true });
    expect(chatMovedOn([typed("u0"), question], question)).toBe(false);
    expect(chatMovedOn([question, paneNote("n1"), peer("p1")], question)).toBe(false);
    expect(chatMovedOn([question, typed("u1")], question)).toBe(true);
    expect(chatMovedOn([question, botText("b1")], question)).toBe(true);
    expect(chatMovedOn([typed("u2"), botText("b2")], question)).toBe(false);
    const call = { id: "c-0123456789ab" };
    expect(chatMovedOn([question, { ...typed("s1"), call }, { ...botText("v1"), call }], question)).toBe(false);
  });
});

describe("questionJumpId", () => {
  const by = (botId: string, message: Message): Message => ({ ...message, from: { botId, name: botId, color: "blue" } });
  const tool = activity;
  const wake = (id: string): Message => ({ id, role: "bot", kind: "routine.run", at: ++at, routineRun: { wake: true } as never });
  const routine = (id: string): Message => ({ id, role: "bot", kind: "routine.run", at: ++at, routineRun: {} as never });
  // the server stamps a card with its asking turn's last text, or nothing when that turn wrote none
  const asked = (replyId?: string) => ask("q", replyId ? { staysOpen: true, replyId } : { staysOpen: true });
  const jump = (messages: Message[], question: Message, hasMore = false) => questionJumpId(messages, question, pinnedQuestion({ messages }), hasMore);

  it.each<[string, (q: Message) => Message[], string]>([
    ["typed turn, reply then card", (q) => [typed("u0"), tool("a0"), botText("b1"), q], "b1"],
    ["turn woken by a pane note, no text", (q) => [typed("u0"), botText("b-prev"), paneNote("n1"), tool("a1"), tool("a2"), q], "q"],
    ["turn woken by a peer note, no text", (q) => [typed("u0"), botText("b-prev"), peer("p1"), tool("a1"), q], "q"],
    ["turn woken by wake_me, no text", (q) => [typed("u0"), botText("b-prev"), wake("w1"), tool("a1"), q], "q"],
    ["turn started by a routine run, no text", (q) => [typed("u0"), botText("b-prev"), routine("r1"), tool("a1"), q], "q"],
    ["three woken turns with no text", (q) => [typed("u0"), botText("b-old"), paneNote("n1"), tool("a1"), paneNote("n2"), tool("a2"), paneNote("n3"), tool("a3"), q], "q"],
    ["a later woken turn writes text", (q) => [typed("u0"), tool("a0"), q, paneNote("n1"), tool("a1"), botText("b-later")], "q"],
    ["person steers mid-turn before the card", (q) => [typed("u0"), botText("b1"), { ...typed("u1"), steered: true }, tool("a1"), q], "q"],
    ["room: ada text, max text, ada asks", (q) => [typed("u0"), by("ada", botText("ada-1")), by("max", botText("max-1")), by("ada", q)], "ada-1"],
    ["room: max calls ada back, ada asks with no text", (q) => [typed("u0"), by("ada", botText("ada-round1")), by("max", botText("max-asks-ada")), by("ada", tool("a1")), by("ada", q)], "q"],
  ])("lands on the asking turn's own text, else on the question: %s", (_name, shape, target) => {
    const messages = shape(asked(target === "q" ? undefined : target));
    const question = messages.find((message) => message.id === "q")!;
    expect(jump(messages, question)).toBe(target);
  });

  it("pages in a reply older than the loaded tail, and lands on the question once no older page is left", () => {
    const question = asked("b-unloaded");
    expect(jump([tool("a1"), tool("a2"), question, tool("a3"), botText("b-after")], question, true)).toBe("b-unloaded");
    expect(jump([tool("a1"), tool("a2"), question], question, false)).toBe("q");
  });

  it("lands on the question for an older record with no stamped turn, even with text just before it", () => {
    const question = ask("q1");
    expect(jump([typed("u0"), botText("b1"), activity("a1"), question], question)).toBe("q1");
  });

  it("lands on the question when the stamped text is hidden", () => {
    const question = asked("b1");
    expect(jump([typed("u0"), { ...botText("b1"), summarized: true }, question], question)).toBe("q");
  });

  it("keeps an older question's own record as the target, only while it is shown", () => {
    const old = ask("q1", { staysOpen: true });
    const newest = ask("q2", { staysOpen: true });
    const messages = [typed("u0"), botText("b1"), old, newest];
    expect(questionJumpId(messages, old, pinnedQuestion({ messages }))).toBe("q1");
    expect(questionJumpId(messages, newest, pinnedQuestion({ messages }))).toBe("q2");
    // edited away: the older card sits on a branch the chat no longer shows
    expect(questionJumpId([typed("u2"), botText("b2"), newest], old, newest)).toBeNull();
  });
});

describe("a chat switched to after it opened offscreen", () => {
  const thread = Array.from({ length: 400 }, (_, i) => (i === 340 || i === 390 ? { ...ask(`m${i}`, { staysOpen: true }), at: i } : { ...botText(`m${i}`), at: i }));
  const page = thread.slice(-200);

  it.each(["bots", "groups"] as const)("pins every waiting card its full page would in %s", (list) => {
    const tail = page.slice(-offscreenLimit(page as never, 200, {}));
    const chat = { id: "a", threadId: "t", messages: tail, hasMore: true };
    let state = { ...initialState, [list]: [chat] } as AppState;
    expect(openQuestion(state[list][0]!)).toBe(thread[390]);
    state = reducer(state, { type: "olderMessages", threadId: "t", before: tail[0]!.id, messages: thread.slice(200, 400 - tail.length), hasMore: true });
    expect(needsYou(state[list][0]!).questions).toEqual([thread[340], thread[390]]);
  });
});

describe("an answer to a card above the rows a chat pins from", () => {
  const rows = (from: number, to: number) => Array.from({ length: to - from }, (_, k) => botText(`m${from + k}`));
  const answer = (messages: readonly Message[], card: Message, choice: string, id: string): Message[] => [
    ...messages.map((m) => (m === card ? { ...m, card: { ...m.card!, answered: choice } } : m)),
    { ...typed(id, answerText(messages, card, choice)), answersCard: card.id },
  ];
  const scrolled = (tail: Message[], older: Message[]) => {
    // SAFETY: olderMessages reads only a chat's id, thread, rows and hasMore
    const state = { ...initialState, bots: [{ id: "a", threadId: "t", messages: tail, hasMore: true }] } as AppState;
    return reducer(state, { type: "olderMessages", threadId: "t", before: tail[0]!.id, messages: older, hasMore: true }).bots[0]!;
  };

  it("keeps the newest free-text question pinned when an older card is answered inline after reading back", () => {
    const thread = [...rows(0, 100), ask("m100", { staysOpen: true }), ...rows(101, 390), ask("m390", { staysOpen: true, options: [] }), ...rows(391, 400)];
    const chat = scrolled(thread.slice(200), thread.slice(0, 200));
    expect(chat.pageHead).toBe("m200");
    const messages = answer(chat.messages, chat.messages.find((m) => m.id === "m100")!, "No", "m400");
    expect(messages.at(-1)!.text).toBe("Re: “question m100”\nNo");
    expect(needsYou({ ...chat, messages }).questions).toEqual([thread[390]]);
  });

  it("keeps a free-text question a quoted answer to an older card follows in a chat switched to", () => {
    const asked = [...rows(0, 250), ask("m250", { staysOpen: true }), ...rows(251, 300), ask("m300", { staysOpen: true, options: [] }), ...rows(301, 350)];
    const thread = [...answer(asked, asked[250]!, "No", "m350"), ...rows(351, 400)];
    // SAFETY: these rows carry every field offscreenLimit reads from a server row
    const tail = thread.slice(-offscreenLimit(thread as never, 200, {}));
    expect(tail[0]!.id).toBe("m300");
    expect(needsYou(scrolled(tail, thread.slice(-tail.length - 200, -tail.length))).questions).toEqual([thread[300]]);
  });
});

describe("a reply that starts like a quoted answer", () => {
  const waiting = (rows: readonly Message[]) => [...askStates(rows)].flatMap(([card, status]) => (status.state === "waiting" ? [card.id] : []));
  const said = (id: string, text: string, more: Partial<Message> = {}): Message => ({ ...typed(id, text), ...more });

  it("answers a free-text question when typed on one line", () => {
    const question = ask("q1", { staysOpen: true, options: [] });
    const reply = said("u1", "Re: “Q4 Budget”");
    expect(waiting([question, reply])).toEqual([]);
    expect(askStates([question, reply]).get(question)).toEqual({ state: "answered", reply: "Re: “Q4 Budget”", by: reply });
    // SAFETY: closedAskNotes reads only the ask fields these rows share with a server row
    expect(closedAskNotes([question, reply] as never, reply.text!, reply.id)).toEqual([]);
  });

  it("answers a free-text question when typed over several lines", () => {
    const question = ask("q1", { staysOpen: true, options: [] });
    const reply = said("u1", "Re: “Q4 Budget”\nLooks good to me");
    expect(askStates([question, reply]).get(question)).toEqual({ state: "answered", reply: "Re: “Q4 Budget”", by: reply });
  });

  it("answers the card a tapped choice names before its answered patch", () => {
    const question = ask("q1", { staysOpen: true, options: ["Re: “Q4 Budget”", "Q4 Budget"] });
    const reply = said("u1", "Re: “Q4 Budget”", { answersCard: "q1" });
    expect(askStates([question, reply]).get(question)).toEqual({ state: "answered", reply: "Re: “Q4 Budget”", by: reply });
    // SAFETY: closedAskNotes reads only the ask fields these rows share with a server row
    expect(closedAskNotes([question, reply] as never, reply.text!, reply.id)).toEqual([]);
  });

  it.each(["image", "file"])("never shows the path of an %s sent alone", (kind) => {
    const question = ask("q1", { staysOpen: true, options: [] });
    const reply = said("u1", `<attached-${kind} path="C:\\Users\\jo\\loom.png" />`, { answersCard: "q1" });
    expect(askStates([question, reply]).get(question)).toEqual({ state: "answered", reply: ANSWERED_IN_CHAT, by: reply });
  });

  it.each([
    ["pasted", '<pasted-text index="1">\nRent is due\non Friday\n</pasted-text>', "Rent is due"],
    ["pasted with a tag in it", '<pasted-text index="1" encoding="xml">\nUse &lt;pasted-text&gt; &amp; go\n</pasted-text>', "Use <pasted-text> & go"],
    ["cut to its tag by an older PC", '<pasted-text index="1">', ANSWERED_IN_CHAT],
  ])("shows the words of an answer %s", (_name, text, reply) => {
    const question = ask("q1", { staysOpen: true, options: [] });
    const answer = said("u1", text, { answersCard: "q1" });
    expect(askStates([question, answer]).get(question)).toEqual({ state: "answered", reply, by: answer });
    const settled = ask("q1", { staysOpen: true, options: [], answered: text });
    expect(askUserStatus([settled], settled)).toEqual({ state: "answered", reply });
  });

  it("closes an older-style card", () => {
    expect(waiting([ask("q1"), said("u1", "Re: “notes”")])).toEqual([]);
  });

  it("answers the room host's free-text question", () => {
    const ada = { botId: "ada", name: "Ada", color: "blue" as const };
    const max = { botId: "max", name: "Max", color: "green" as const };
    const q1 = { ...ask("q1", { staysOpen: true, options: ["Prod", "Staging"] }), from: ada };
    const q2 = { ...ask("q2", { staysOpen: true, options: [] }), from: max };
    const host = { kind: "host" as const, id: "h", name: "Host" };
    const teammate = said("t1", "Looks fine", { author: { kind: "person", id: "p1", name: "Pat" } });
    const choice = said("h1", answerText([q1, q2], q1, "Prod"), { author: host, answersCard: "q1" });
    expect(waiting([q1, q2, teammate, choice])).toEqual(["q2"]);
    expect(waiting([q1, q2, teammate, choice, said("h2", "Re: “v2.1 rollout”", { author: host })])).toEqual([]);
  });
});

it.each(["bots", "groups"] as const)("does not light up %s for a request brought in by scrolling", (list) => {
  const messages = Array.from({ length: 200 }, (_, i) => botText(`m${i}`));
  const chat = { id: "a", threadId: "t", messages, hasMore: true };
  const state = { ...initialState, [list]: [chat] } as AppState;
  const next = reducer(state, { type: "olderMessages", threadId: "t", before: "m0", messages: [approval()], hasMore: false });
  expect(chatNeedsYou(next[list][0]!)).toBe(false);
});

it.each(["bots", "groups"] as const)("clears a carried request in %s before its row is paged in", (list) => {
  const request = approval();
  const chat = { id: "a", threadId: "t", messages: [botText("tail")], earlierRequests: [request], hasMore: true };
  const state = { ...initialState, [list]: [chat] } as AppState;
  expect(chatNeedsYou(state[list][0]!)).toBe(true);
  const message = { ...request, card: { ...request.card!, answered: "allow" } };
  const next = reducer(state, { type: "messagePatched", threadId: "t", message });
  expect(chatNeedsYou(next[list][0]!)).toBe(false);
});
