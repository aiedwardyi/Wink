import { describe, expect, it } from "vitest";

import { anyChatNeedsYou, askUserStatus, chatMovedOn, chatNeedsYou, needsYou, openQuestion, pinnedQuestion, questionJumpId } from "./open-question";
import { initialState, reducer, type AppState, type Message } from "@/state/store";
import { offscreenLimit } from "../../server/chat-tail";
import { answerText, askStates } from "../../shared/open-question";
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
const botText = (id: string): Message => ({ id, role: "bot", kind: "text", at: ++at, text: "Still working on the rest." });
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
    expect(chatNeedsYou({ messages: [], activity: "waiting-on-you" })).toBe(true);
    expect(chatNeedsYou({ messages: [], activity: "working" })).toBe(false);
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

  it("still glows for an approval or engine question above the opened page", () => {
    expect(needsYou({ messages: [approval(), typed("u0"), botText("b1")], pageHead: "u0" })).toMatchObject({ question: null, request: true });
    expect(needsYou({ messages: [ask("q1", { requestId: "native-1", askUser: undefined }), typed("u0")], hasMore: true, pageHead: "u0" })).toMatchObject({ question: null, request: true });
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

  it.each<[string, (q: Message) => Message[], string | undefined]>([
    ["typed turn, reply then card", (q) => [typed("u0"), tool("a0"), botText("b1"), q], "b1"],
    ["turn woken by a pane note, no text", (q) => [typed("u0"), botText("b-prev"), paneNote("n1"), tool("a1"), tool("a2"), q], undefined],
    ["turn woken by a peer note, no text", (q) => [typed("u0"), botText("b-prev"), peer("p1"), tool("a1"), q], undefined],
    ["turn woken by wake_me, no text", (q) => [typed("u0"), botText("b-prev"), wake("w1"), tool("a1"), q], undefined],
    ["turn started by a routine run, no text", (q) => [typed("u0"), botText("b-prev"), routine("r1"), tool("a1"), q], undefined],
    ["three woken turns with no text", (q) => [typed("u0"), botText("b-old"), paneNote("n1"), tool("a1"), paneNote("n2"), tool("a2"), paneNote("n3"), tool("a3"), q], undefined],
    ["a later woken turn writes text", (q) => [typed("u0"), tool("a0"), q, paneNote("n1"), tool("a1"), botText("b-later")], undefined],
    ["person steers mid-turn before the card", (q) => [typed("u0"), botText("b1"), { ...typed("u1"), steered: true }, tool("a1"), q], undefined],
    ["room: ada text, max text, ada asks", (q) => [typed("u0"), by("ada", botText("ada-1")), by("max", botText("max-1")), by("ada", q)], "ada-1"],
    ["room: max calls ada back, ada asks with no text", (q) => [typed("u0"), by("ada", botText("ada-round1")), by("max", botText("max-asks-ada")), by("ada", tool("a1")), by("ada", q)], undefined],
  ])("lands on the asking turn's own text only: %s", (_name, shape, replyId) => {
    const messages = shape(asked(replyId));
    const question = messages.find((message) => message.id === "q")!;
    expect(jump(messages, question)).toBe(replyId ?? null);
  });

  it("pages in a reply older than the loaded tail, and does nothing once no older page is left", () => {
    const question = asked("b-unloaded");
    expect(jump([tool("a1"), tool("a2"), question, tool("a3"), botText("b-after")], question, true)).toBe("b-unloaded");
    expect(jump([tool("a1"), tool("a2"), question], question, false)).toBeNull();
  });

  it("does nothing for an older record with no stamped turn, even with text just before it", () => {
    const question = ask("q1");
    expect(jump([typed("u0"), botText("b1"), activity("a1"), question], question)).toBeNull();
  });

  it("does nothing when the stamped text is hidden", () => {
    const question = asked("b1");
    expect(jump([typed("u0"), { ...botText("b1"), summarized: true }, question], question)).toBeNull();
  });

  it("keeps an older question's own record as the target, only while it is shown", () => {
    const old = ask("q1", { staysOpen: true });
    const newest = ask("q2", { staysOpen: true });
    const messages = [typed("u0"), botText("b1"), old, newest];
    expect(questionJumpId(messages, old, pinnedQuestion({ messages }))).toBe("q1");
    expect(questionJumpId(messages, newest, pinnedQuestion({ messages }))).toBeNull();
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
