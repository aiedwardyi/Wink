// The ask_user endpoint: sender and thread checks, the marked card it posts,
// choice capping, and exactly one alert per question.
import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

import { ASK_USER_QUESTION_MAX, askTurnTexts, askUserCardPatchSchema, askUserChoices, askUserRequestSchema, closedAskNotes, memberClosedAskNotes, postAskUser, settledReplayQuestions, skippedQuestion, watchSkippedQuestions, type AskUserDeps, type AskUserRequest } from "./ask-user.ts";
import { orderPrompt } from "./main-order.ts";
import { buildNotification, type Notification } from "./notify.ts";
import type { MausColor, Message, StoreChange } from "./store.ts";
import { fileLeftovers, type TaskAsk } from "./task-asks.ts";
import { evalSlice, sliceBetween } from "./testing/source-slice.ts";
import { turnLeftovers } from "./turn-leftovers.ts";

type Bot = { id: string; name: string; color: MausColor };

function harness(conversations = new Map<string, { group?: object }>([["bot-a:thread-a", {}]])) {
  const bots = new Map<string, Bot>([["bot-a", { id: "bot-a", name: "Ada", color: "teal" }]]);
  const appended: Array<{ threadId: string; message: Omit<Message, "id" | "at"> }> = [];
  const alerts: Array<{ bot: Bot; threadId: string; question: string }> = [];
  const deps: AskUserDeps<Bot> = {
    bot: (id) => bots.get(id),
    conversation: (botId, threadId) => conversations.get(`${botId}:${threadId}`) ?? null,
    appendMessage: (threadId, message) => {
      appended.push({ threadId, message });
      return { ...message, id: `m-${appended.length}`, at: 1 };
    },
    activePath: () => [],
    patchMessage: () => null,
    cancelHeld: () => false,
    alertThread: (_bot, threadId) => threadId,
    notifyQuestion: (bot, threadId, question) => alerts.push({ bot, threadId, question }),
    whenSettled: (_botId, _threadId, post) => post(),
  };
  return { deps, appended, alerts };
}

const ask = (deps: AskUserDeps<Bot>, body: Partial<AskUserRequest>) => postAskUser(deps, askUserRequestSchema.parse(body));

describe("the asking turn's text", () => {
  it("is the last text of the bot's current turn in that thread", () => {
    const texts = askTurnTexts();
    texts.started("ada", "t", "turn-1");
    texts.text("ada", "t", "turn-1", "m1");
    texts.text("ada", "t", "turn-1", "m2");
    expect(texts.last("ada", "t")).toBe("m2");
    expect(texts.last("ada", "other")).toBeUndefined();
    expect(texts.last("max", "t")).toBeUndefined();
  });

  it("forgets an earlier turn's text once a new turn starts, with or without a start event", () => {
    const texts = askTurnTexts();
    texts.text("ada", "t", "turn-1", "m1");
    texts.started("ada", "t", "turn-2");
    expect(texts.last("ada", "t")).toBeUndefined();
    texts.text("ada", "t", "turn-3", "m3");
    expect(texts.last("ada", "t")).toBe("m3");
  });

  it("keeps each room member's turn apart", () => {
    const texts = askTurnTexts();
    texts.started("ada", "room", "turn-a");
    texts.text("ada", "room", "turn-a", "ada-1");
    texts.started("max", "room", "turn-m");
    texts.text("max", "room", "turn-m", "max-1");
    expect(texts.last("ada", "room")).toBe("ada-1");
    texts.started("ada", "room", "turn-a2");
    expect(texts.last("ada", "room")).toBeUndefined();
  });

  it("keeps the final answer over commentary written after it", () => {
    const texts = askTurnTexts();
    texts.started("ada", "t", "turn-1");
    texts.text("ada", "t", "turn-1", "note", "commentary");
    texts.text("ada", "t", "turn-1", "final", "final_answer");
    texts.text("ada", "t", "turn-1", "late", "commentary");
    expect(texts.last("ada", "t")).toBe("final");
  });
});

describe("ask-user endpoint", () => {
  it("saves only a short forecast on the posted card and leaves the alert alone", () => {
    const { deps, alerts, appended } = harness();
    const request = { fromBotId: "bot-a", fromThreadId: "thread-a", question: "Which look?", choices: ["Tiles (my pick)", "List"] };
    const words = "A B C D E F G H I J K L";
    ask(deps, { ...request, expect: words });
    expect(appended[0]!.message.card?.expect).toBe(words);
    expect(JSON.stringify(alerts)).not.toContain(words);
    for (const guess of [words + " M", " ", "0 issues", "run_tests", "home.tsx"]) {
      ask(deps, { ...request, expect: guess });
      expect(appended.at(-1)!.message.card).not.toHaveProperty("expect");
    }
    expect(askUserCardPatchSchema.parse({ expect: "afterwards" })).toEqual({});
  });

  it("uses the linked revised answer even when the card only saved its label", () => {
    const { deps } = harness();
    const request = { fromBotId: "bot-a", fromThreadId: "thread-a", question: "Which look?", close: true, answer: "List", came: "The menu fits" };
    const card: Message = { id: "q", at: 10, role: "bot", kind: "options", card: { title: "", subtitle: request.question, askUser: true, options: ["Tiles", "List"], answered: "List" } };
    deps.activePath = () => [
      card,
      { id: "a", role: "user", kind: "text", at: 12, answersCard: "q", text: "Tiles" },
      { id: "b", role: "user", kind: "text", at: 14, answersCard: "q", text: "List" },
      { id: "r", role: "bot", kind: "text", at: 15, text: request.came },
    ];
    deps.patchMessage = (_thread, _id, patch) => Object.assign(card, patch);
    ask(deps, request);
    expect(card.card?.came).toEqual({ messageId: "r", text: request.came, answerId: "b", at: expect.any(Number) });
  });

  const answeredCard = (...rows: Message[]) => {
    const { deps } = harness();
    const request = { fromBotId: "bot-a", fromThreadId: "thread-a", question: "Which look?", close: true };
    const card: Message = { id: "q", at: 10, role: "bot", kind: "options", card: { title: "", subtitle: request.question, askUser: true, options: ["Tiles (Recommended)", "List"], answered: "Tiles" } };
    deps.activePath = () => [card, { id: "a", role: "user", kind: "text", at: 12, answersCard: "q", text: "Tiles" }, ...rows];
    deps.patchMessage = (_thread, _id, patch) => Object.assign(card, patch);
    return (came?: string, answer?: string, asExpected?: boolean) => {
      ask(deps, { ...request, came, answer, asExpected });
      return card.card?.came;
    };
  };

  it("keeps the verdict only with the report the card accepts", () => {
    const report = answeredCard(
      { id: "done", role: "bot", kind: "text", at: 13, text: "The menu is clipped" },
      { id: "said", role: "user", kind: "text", at: 14, text: "I can see the whole menu" },
    );
    expect(report(undefined, "Tiles", true)).toBeUndefined();
    expect(report("Never said", "Tiles", true)).toBeUndefined();
    expect(report("The menu is clipped", "Tiles", false)).toMatchObject({ messageId: "done", asExpected: false });
    expect(report("Never said", "Tiles", true)?.asExpected).toBe(false);
    expect(report("I can see the whole menu", "Tiles", true)).toMatchObject({ messageId: "said", asExpected: true });
    expect(report("The menu is clipped", "Tiles", false)?.asExpected).toBe(true);
  });

  it("drops an earlier verdict when the replacement leaves it out", () => {
    const first: Message = { id: "done", role: "bot", kind: "text", at: 13, text: "All rows fit" };
    const report = answeredCard(first, { id: "later", role: "bot", kind: "text", at: 14, text: "The preview opened" });
    expect(report(first.text, "Tiles", true)?.asExpected).toBe(true);
    first.takenBack = true;
    expect(report("The preview opened", "Tiles")).not.toHaveProperty("asExpected");
    expect(askUserRequestSchema.parse({ asExpected: "false" }).asExpected).toBeUndefined();
  });

  it("keeps the first answer's id when the same choice is tapped again under a newer question", () => {
    const report = answeredCard(
      { id: "q2", at: 13, role: "bot", kind: "options", card: { title: "", subtitle: "Which font?", askUser: true, staysOpen: true, options: ["Serif", "Sans"] } },
      { id: "b", role: "user", kind: "text", at: 14, answersCard: "q", text: "Re: “Which look?”\nTiles" },
      { id: "r", role: "bot", kind: "text", at: 15, text: "The menu fits" },
    );
    expect(report("The menu fits")).toEqual({ messageId: "r", text: "The menu fits", answerId: "a", at: expect.any(Number) });
  });

  it("lets the person's own words replace the bot's report, never the other way round", () => {
    const report = answeredCard(
      { id: "done", role: "bot", kind: "text", at: 13, text: "Built it. The menu fits." },
      { id: "said", role: "user", kind: "text", at: 14, text: "it got sloppy, its faded. can you fix it" },
      { id: "fixed", role: "bot", kind: "text", at: 15, text: "Fixed. The menu is sharp again." },
    );
    expect(report("The menu fits")?.messageId).toBe("done");
    expect(report("it got sloppy, its faded")).toEqual({ messageId: "said", text: "it got sloppy, its faded", answerId: "a", at: expect.any(Number) });
    expect(report("The menu is sharp again")?.messageId).toBe("said");
  });

  it("credits the person when the bot repeats their words", () => {
    const report = answeredCard(
      { id: "done", role: "bot", kind: "text", at: 13, text: "The menu fits." },
      { id: "said", role: "user", kind: "text", at: 14, text: "The menu is broken" },
      { id: "echo", role: "bot", kind: "text", at: 15, text: "The menu is broken, I will check." },
    );
    const first = report("The menu fits")!;
    expect(first.messageId).toBe("done");
    const next = report("The menu is broken")!;
    expect(next.messageId).toBe("said");
    expect(next.at).toBeGreaterThan(first.at!);
    expect(next.gone).toBeUndefined();
  });

  it("names the reports whose words left the chat", () => {
    const said: Message = { id: "said", role: "user", kind: "text", at: 13, text: "The menu is broken" };
    const done: Message = { id: "done", role: "bot", kind: "text", at: 14, text: "The menu fits." };
    const report = answeredCard(said, done, { id: "last", role: "user", kind: "text", at: 15, text: "The menu jumps" });
    const first = report("The menu is broken")!;
    said.takenBack = true;
    const second = report("The menu fits")!;
    expect(second).toMatchObject({ messageId: "done", gone: [first.at] });
    expect(report("The menu jumps")).toMatchObject({ messageId: "last", gone: [first.at] });
  });

  it("files no result of a choice the person has changed since", () => {
    const report = answeredCard(
      { id: "b", role: "user", kind: "text", at: 13, answersCard: "q", text: "List" },
      { id: "r", role: "user", kind: "text", at: 14, text: "Tiles is broken" },
      { id: "l", role: "user", kind: "text", at: 15, text: "The rows are neat" },
    );
    expect(report("Tiles is broken", "Tiles (Recommended)")).toBeUndefined();
    expect(report("Tiles is broken", "tiles")).toBeUndefined();
    expect(report("The rows are neat", "List")).toMatchObject({ messageId: "l", answerId: "b" });
  });

  it.each([
    { id: "p", role: "user", kind: "text", at: 14, text: "The menu jumps", author: { kind: "person", id: "p", name: "Mina" } },
    { id: "b", role: "user", kind: "text", at: 14, text: "The menu jumps", from: { botId: "bot-b", name: "Other", color: "teal" } },
    { id: "w", role: "user", kind: "text", at: 14, text: "The menu jumps", takenBack: true },
    { id: "e", role: "user", kind: "text", at: 11, text: "The menu jumps" },
    { id: "k", role: "user", kind: "text", at: 14, text: "Re: “The menu jumps, fix it?”\nYes", answersCard: "q3" },
    { id: "g", role: "user", kind: "text", at: 14, text: "> The menu jumps\nis that so" },
    { id: "u", role: "user", kind: "text", at: 14, text: "The menu jumps?" },
  ] as Message[])("takes no words the person did not type after the answer: $id", (row) => {
    expect(answeredCard(row)("The menu jumps")).toBeUndefined();
  });

  it("keeps the same first valid report whether the answer was filed yet or not", () => {
    const { deps } = harness();
    const request = { fromBotId: "bot-a", fromThreadId: "thread-a", question: "Which look?", close: true };
    const card: Message = { id: "q", at: 10, role: "bot", kind: "options", card: { title: "", subtitle: request.question, askUser: true, options: ["Tiles"], answered: "Tiles" } };
    const rows: Message[] = [card, { id: "a", role: "user", kind: "text", at: 12, answersCard: "q", text: "Tiles" }];
    deps.activePath = () => rows;
    deps.patchMessage = (_thread, _id, patch) => Object.assign(card, patch);
    for (const text of ["0 issues", "The menu fits", "home.tsx", "The menu scrolls"]) {
      rows.push({ id: "r" + rows.length, at: 13 + rows.length, role: "bot", kind: "text", text });
      ask(deps, { ...request, came: text });
    }
    expect(card.card?.came).toEqual({ messageId: "r3", text: "The menu fits", answerId: "a", at: expect.any(Number) });
  });

  it.each([{ takenBack: true }, { text: "I was mistaken" }, {}])("allows a new report when its predecessor is no longer supported: %o", (edit) => {
    const { deps } = harness();
    const request = { fromBotId: "bot-a", fromThreadId: "thread-a", question: "Which look?", close: true };
    const card: Message = { id: "q", at: 10, role: "bot", kind: "options", card: { title: "", subtitle: request.question, askUser: true, options: ["Tiles"], answered: "Tiles" } };
    const prior: Message = { id: "prior", role: "bot", kind: "text", at: 13, text: "The menu fits" };
    const rows: Message[] = [card, { id: "a", role: "user", kind: "text", at: 12, answersCard: "q", text: "Tiles" }, prior];
    deps.activePath = () => rows;
    deps.patchMessage = (_thread, _id, patch) => Object.assign(card, patch);
    ask(deps, { ...request, came: prior.text });
    expect(card.card?.came?.messageId).toBe(prior.id);
    Object.assign(prior, edit);
    if (!Object.keys(edit).length) rows.push({ id: "again", role: "user", kind: "text", at: 14, answersCard: "q", text: "Tiles" });
    rows.push({ id: "new", role: "bot", kind: "text", at: 15, text: "The menu jumps" });
    ask(deps, { ...request, came: "The menu jumps" });
    expect(card.card?.came?.messageId).toBe("new");
  });

  it.each([false, true])("reports only from a later chat message with a prior dismissal=%s", (dismissed) => {
    const { deps, appended } = harness();
    const request = { fromBotId: "bot-a", fromThreadId: "thread-a", question: "Which look?", close: true };
    const card: Message = { id: "q", at: 10, role: "bot", kind: "options", card: { title: "", subtitle: request.question, askUser: true, options: ["Tiles"], answered: "Tiles" } };
    const text = "The menu fits";
    const rows: Message[] = [card, { id: "old", role: "bot", kind: "text", at: 11, text }, { id: "a", role: "user", kind: "text", at: 12, answersCard: "q", text: "Tiles" }];
    if (dismissed) rows.unshift({ ...card, id: "old-q", at: 1, card: { ...card.card!, answered: undefined, dismissed: true } });
    deps.activePath = () => rows;
    const patch = vi.fn(() => card);
    deps.patchMessage = patch;
    ask(deps, { ...request, came: text });
    rows.push({ id: "new", at: 13, role: "bot", kind: "text", text: text + " now." });
    rows.push({ id: "other", at: 14, role: "bot", kind: "text", text: "Not as expected, the page is unresponsive." });
    for (const came of ["The menu worked", "responsive", "The page is"]) ask(deps, { ...request, came });
    expect(patch).not.toHaveBeenCalled();
    ask(deps, { ...request, came: text, expect: "too late" });
    expect(patch).toHaveBeenCalledExactlyOnceWith("thread-a", "q", { card: { ...card.card, came: { messageId: "new", text, answerId: "a", at: expect.any(Number) } } });
    expect(appended).toHaveLength(0);
  });
  it("posts a marked question card into the sender's own thread and alerts once", () => {
    const h = harness();
    const res = ask(h.deps, { fromBotId: "bot-a", fromThreadId: "thread-a", question: "  Prod or staging?  ", choices: ["Prod", "Staging"] });
    expect(res).toEqual({ status: 201, body: { messageId: "m-1" } });
    expect(h.appended).toEqual([
      {
        threadId: "thread-a",
        message: {
          role: "bot",
          kind: "options",
          card: { title: "Your bot has a question", subtitle: "Prod or staging?", options: ["Prod", "Staging"], askUser: true, staysOpen: true },
        },
      },
    ]);
    expect(h.appended[0].message.card).not.toHaveProperty("requestId");
    expect(h.alerts).toEqual([{ bot: expect.objectContaining({ id: "bot-a" }), threadId: "thread-a", question: "Prod or staging?" }]);
  });

  it("stamps the card with the asking turn's last text, read when the held card posts", () => {
    const h = harness();
    let held: (() => void) | undefined;
    let reply: string | undefined = "early";
    h.deps.whenSettled = (_botId, _threadId, post) => { held = post; };
    h.deps.turnText = (botId, threadId) => (botId === "bot-a" && threadId === "thread-a" ? reply : undefined);
    ask(h.deps, { fromBotId: "bot-a", fromThreadId: "thread-a", question: "Which?" });
    reply = "final";
    held!();
    expect(h.appended[0].message.card?.replyId).toBe("final");
  });

  it("leaves the card unstamped when the asking turn wrote no text", () => {
    const h = harness();
    h.deps.turnText = () => undefined;
    ask(h.deps, { fromBotId: "bot-a", fromThreadId: "thread-a", question: "Which?" });
    expect(h.appended[0].message.card).not.toHaveProperty("replyId");
  });

  it("attributes a room question to its sender", () => {
    const h = harness(new Map([["bot-a:room-1", { group: { id: "g1" } }]]));
    expect(ask(h.deps, { fromBotId: "bot-a", fromThreadId: "room-1", question: "Which?" }).status).toBe(201);
    expect(h.appended[0].message.from).toEqual({ botId: "bot-a", name: "Ada", color: "teal" });
    expect(h.appended[0].message.card?.options).toEqual([]);
  });

  it("drops a held question when its sender leaves the room before posting", () => {
    const rooms = new Map([["bot-a:room-1", { group: {} }]]);
    const h = harness(rooms);
    let post: (() => void) | undefined;
    h.deps.whenSettled = (_botId, _threadId, release) => { post = release; };
    expect(ask(h.deps, { fromBotId: "bot-a", fromThreadId: "room-1", question: "Which?" }).status).toBe(202);
    rooms.clear();
    post!();
    expect(h.appended).toEqual([]);
    expect(h.alerts).toEqual([]);
  });

  it.each(["room-1", "thread-a"])("replays a question in %s only while the posted card is still waiting", (threadId) => {
    const index = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
    const routes = readFileSync(new URL("./internal-routes.ts", import.meta.url), "utf8");
    const producer = sliceBetween(routes, "notifyQuestion: ", "whenSettled:", "question alert");
    const slot = sliceBetween(index, "function replaySlot(", "function writeBroadcastFrame(", "question replay");
    const rows: Message[] = [];
    const h = harness(new Map([[`bot-a:${threadId}`, threadId === "room-1" ? { group: {} } : {}]]));
    const alerts: Notification[] = [];
    const source = `
      ${slot}
      const replayBuffer = [];
      const notify = notification => replayBuffer.push(replaySlot(1, "notify", { notification }, JSON.stringify(notification)));
      const since = 0, wants = () => true, client = {}, res = { write: frame => alerts.push(JSON.parse(frame)) };
      const hooks = { ${producer} };
      const resume = () => { for (const slot of replayFor(client, since)) res.write(replayFrame(slot, since)); };
    `;
    const run = evalSlice<{ hooks: Pick<AskUserDeps<Bot>, "notifyQuestion">; resume(): void }>({
      buildNotification, alerts, settledReplayQuestions, store: {
        groupByThread: () => threadId === "room-1" ? {} : undefined, activeLeaf: () => rows.at(-1)?.id, rowsFrom: () => rows,
      },
    }, ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText + "\nreturn { hooks, resume };", "question replay");
    ask({ ...h.deps, ...run.hooks }, { fromBotId: "bot-a", fromThreadId: threadId, question: "Which?", choices: ["One", "Two"] });
    rows.push({ ...h.appended[0]!.message, id: "m-1", at: 1 });
    run.resume();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ kind: "question", threadId });
    rows.push(said("choice", "One", { answersCard: "m-1" }));
    run.resume();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.cardId).toBe("m-1");
    rows.pop();
    rows[0]!.card!.dismissed = true;
    run.resume();
    expect(alerts).toHaveLength(1);
  });

  it("refuses unknown senders, foreign threads and empty questions without posting or alerting", () => {
    const h = harness();
    expect(ask(h.deps, { fromBotId: "ghost", fromThreadId: "thread-a", question: "x" })).toMatchObject({ status: 403, body: { error: "unknown sender" } });
    expect(ask(h.deps, { fromBotId: "bot-a", fromThreadId: "", question: "x" })).toMatchObject({ status: 400 });
    expect(ask(h.deps, { fromBotId: "bot-a", fromThreadId: "thread-b", question: "x" })).toMatchObject({
      status: 403,
      body: { error: "source thread does not belong to sender" },
    });
    expect(ask(h.deps, { fromBotId: "bot-a", fromThreadId: "thread-a", question: "   " })).toMatchObject({ status: 400 });
    expect(h.appended).toEqual([]);
    expect(h.alerts).toEqual([]);
  });

  it("caps the question and trims and dedupes the choices", () => {
    const h = harness();
    ask(h.deps, { fromBotId: "bot-a", fromThreadId: "thread-a", question: "q".repeat(ASK_USER_QUESTION_MAX + 50) });
    expect(h.appended[0].message.card?.subtitle).toHaveLength(ASK_USER_QUESTION_MAX);
    expect(askUserRequestSchema.parse({ choices: [" a ", "a", "", 4, "b", "c", "d", "e", "f"] }).choices).toHaveLength(9);
    expect(askUserChoices(askUserRequestSchema.parse({ choices: [" a ", "a", "", 4, "b", "c", "d", "e", "f"] }).choices)).toEqual(["a", "b", "c", "d", "e", "f"]);
    expect(askUserChoices(askUserRequestSchema.parse({ choices: [{ detail: "no label" }, { label: "b" }] }).choices)).toEqual(["b"]);
    expect(askUserRequestSchema.parse({ choices: "a,b" }).choices).toEqual([]);
    expect(askUserRequestSchema.parse("not an object")).toEqual({ fromBotId: "", fromThreadId: "", question: "", choices: [] });
  });

  it("keeps a choice's label in the card's options and its one-line detail beside them, only when one was sent", () => {
    const h = harness();
    ask(h.deps, { fromBotId: "bot-a", fromThreadId: "thread-a", question: "Ship?", choices: [{ label: " Now ", detail: " Everyone gets\n it today. " }, "Wait", { label: "Beta" }, { label: "Now", detail: "dupe" }] });
    expect(h.appended[0].message.card).toMatchObject({ options: ["Now", "Wait", "Beta"], details: ["Everyone gets it today.", "", ""] });
    ask(h.deps, { fromBotId: "bot-a", fromThreadId: "thread-a", question: "Plain?", choices: [{ label: "Yes", detail: " " }, "No"] });
    expect(h.appended[1].message.card?.options).toEqual(["Yes", "No"]);
    expect(h.appended[1].message.card).not.toHaveProperty("details");
  });

  it("is routed in the harness with the question alert and never sets waiting-on-you", () => {
    const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
    const routes = readFileSync(new URL("./internal-routes.ts", import.meta.url), "utf8");
    const route = routes.slice(routes.indexOf("askUser: async ("));
    const handler = route.slice(0, route.indexOf("return json(res, result.status, result.body);"));
    expect(handler).toContain("conversation: connectorThread");
    expect(handler).toContain('buildNotification("question", bot, target, question, { cardId })');
    expect(handler).toContain("routineSourceThread(run)");
    expect(handler).toContain("askHold.whenSettled(botId, threadId, post, question, forum)");
    expect(source).toContain("askHold.flush();");
    expect(handler).not.toContain("waiting-on-you");
    const dispatch = source.slice(source.indexOf('if (method === "POST" && path === "/api/internal/ask-user")'));
    const guard = dispatch.slice(0, dispatch.indexOf("// terminal_spawn:"));
    expect(guard).toMatch(/^if \(method === "POST" && path === "\/api\/internal\/ask-user"\) \{\s+return await internalRoutes\.askUser\(req, res\);\s+\}\s+$/);
  });

  it("lets a room persist only an ask_user card's answered or dismissed state", () => {
    const source = readFileSync(new URL("./group-routes.ts", import.meta.url), "utf8");
    const [route, close] = ["patchCard: async (", "closeCard: async ("].map((from) => source.slice(source.indexOf(from)));
    expect(route!.slice(0, route!.indexOf("return json("))).toContain("routes.closeCard(m[1], m[2]!, askUserCardPatchSchema.parse(await readBody(req)))");
    expect(close!.slice(0, close!.indexOf("patchMessage("))).toContain('if (!existing?.card?.askUser) return { status: 404, body: { error: "no such card" } };');
    const index = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
    const cards = index.slice(index.indexOf("m = path.match(/^\\/api\\/groups\\/([\\w-]+)\\/cards\\/([\\w-]+)$/);"));
    const guard = cards.slice(0, cards.indexOf("m = path.match(/^\\/api\\/bots\\/([\\w-]+)\\/messages$/);"));
    expect(guard).toMatch(/^m = path\.match\(.+\);\s+if \(m && method === "PATCH"\) \{\s+return await groupRoutes\.patchCard\(req, res, m\);\s+\}\s+$/);
    expect(askUserCardPatchSchema.parse({ answered: "Prod", dismissed: "yes", requestId: "r1" })).toEqual({ answered: "Prod" });
    expect(askUserCardPatchSchema.parse({ dismissed: true })).toEqual({ dismissed: true });
  });
});

const askCard = (id: string, question: string, extra: Partial<Message> = {}, card: Partial<NonNullable<Message["card"]>> = {}): Message => ({
  id, at: 1, role: "bot", kind: "options", ...extra,
  card: { title: "Your bot has a question", subtitle: question, options: ["Yes", "No"], askUser: true, ...card },
});
const said = (id: string, text: string, extra: Partial<Message> = {}): Message => ({ id, at: 2, role: "user", kind: "text", text, ...extra });
const OPEN = '[2 of your question cards are still open: "Ship it?"; "Which region?". If their latest message answers one in their own words, close that card with ask_user close:true, its exact question text and their exact words as answer.]';
const ONE = '[Your question card is still open: "Ship it?". If their latest message answers it in their own words, close it with ask_user close:true, its exact question text and their exact words as answer.]';
const CLOSED = '[Your question card ("Ship it?") closed unanswered when they typed their latest message. It is gone from their screen; if you still need it, ask again.]';

describe("closed ask_user card note", () => {
  // startTurn's notes block, run on its own with the real helper.
  const index = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const notes = ["  const reportTurn =", "  const closedAsk = closedAskNotes("].map((from, i) =>
    sliceBetween(index, from, i ? "\n  let turnTranscript" : "\n", "server/ask-user.test.ts")).join("\n");
  const run = evalSlice<any>({}, `${ts.transpileModule(`function run(scope) { with (scope) { ${notes}\n return turnPrompt; } }`, {
    compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.None },
  }).outputText}\nreturn run;`, "turnPrompt scope in server/ask-user.test.ts");
  const turnPrompt = (activeMessages: Message[], userMessage: Message) => run({
    opts: undefined, ownWords: false, ownTools: false, activeMessages, userMessage, text: userMessage.text, closedAskNotes, currentPrompt: userMessage.text,
    recallNotes: [], threadSyncV2: null, webhook: false, privateHelper: false, taskOnly: false, guestRoster: undefined,
    ownChat: true, commsDepth: 0, memoryPass: { mainOrder: () => "" }, orderPrompt,
    mailForTurn: () => [], store: {}, threadId: "t1", paneNoteIds: [], modelContextWindow: 200_000, paneTokens: 0,
    accountNotices: { forTurn: () => ({ text: "" }) }, paneNotes: [], refused: [], routineCards: [], quickAnswers: [], roomEchoes: [], callLines: [], stoppedNotes: [], bot: { id: "bot-a" }, askNotes: [] });

  it("tells the bot its open card closed when the user typed past it", () => {
    const typed = said("u1", "what's for lunch?");
    expect(turnPrompt([said("u0", "hi"), askCard("c1", "Ship it?"), typed], typed)).toBe(`${CLOSED}\n\nCurrent message:\n\nwhat's for lunch?`);
  });

  it("adds nothing once the card was answered, dismissed, superseded or already closed", () => {
    const typed = said("u2", "ok");
    expect(turnPrompt([askCard("c1", "Ship it?", {}, { answered: "Yes" }), typed], typed)).toBe("ok");
    expect(turnPrompt([askCard("c1", "Ship it?", {}, { dismissed: true }), typed], typed)).toBe("ok");
    expect(turnPrompt([askCard("c1", "Ship it?"), said("u1", "later"), typed], typed)).toBe("ok");
    expect(turnPrompt([said("u0", "hi"), typed], typed)).toBe("ok");
  });

  it("tells the bot its card closed when a line was said on a call in between", () => {
    const typed = said("u1", "later");
    expect(closedAskNotes([askCard("c1", "Ship it?"), said("s1", "hm", { call: { id: "c-0123456789ab" } }), typed], "later", "u1")).toEqual([CLOSED]);
  });

  it("tells the bot its card is still open when it stays open past the typed message", () => {
    const ada = { botId: "bot-a", name: "Ada", color: "teal" as const };
    expect(closedAskNotes([askCard("c1", "Ship it?", {}, { staysOpen: true }), said("u1", "hm")], "hm", "u1")).toEqual([ONE]);
    expect(memberClosedAskNotes([askCard("c1", "Ship it?", { from: ada }, { staysOpen: true }), said("u1", "hm")], "bot-a")).toEqual([ONE]);
  });

  it("accepts a typed answer when the saved question has no options field", () => {
    const asked = askCard("c1", "Ship it?", {}, { staysOpen: true, options: undefined });
    expect(closedAskNotes([asked], "after lunch")).toEqual([]);
  });

  it("treats a tapped choice as the answer even before its patch lands", () => {
    expect(closedAskNotes([askCard("c1", "Ship it?"), said("u1", "Yes")], "Yes", "u1")).toEqual([]);
  });

  it("reads only the newest card, never approvals, and only for a message the person sent", () => {
    expect(closedAskNotes([askCard("c0", "Old?"), askCard("c1", "Ship it?"), said("u1", "hm")], "hm", "u1")).toEqual([CLOSED]);
    expect(closedAskNotes([askCard("c1", "Ship it?", {}, { askUser: undefined, requestId: "r1", tool: "Bash" }), said("u1", "hm")], "hm", "u1")).toEqual([]);
    expect(closedAskNotes([askCard("c1", "Ship it?"), said("u1", "hm", { from: { botId: "b", name: "B", color: "teal" } })], "hm", "u1")).toEqual([]);
    expect(closedAskNotes([askCard("c1", "Ship it?"), said("u1", "hm")], "hm", "missing")).toEqual([]);
  });

  it("covers a steered message not yet in the transcript, with the question bounded", () => {
    expect(closedAskNotes([askCard("c1", "Ship it?")], "hm")).toEqual([CLOSED]);
    const [line] = closedAskNotes([askCard("c1", "q".repeat(ASK_USER_QUESTION_MAX))], "hm");
    expect(line).toContain(`("${"q".repeat(199)}…")`);
  });

  it("puts every open card in the turn prompt when two or more wait", () => {
    const typed = said("u1", "staging first");
    const open = [askCard("c1", "Ship it?", {}, { staysOpen: true }), askCard("c2", "Which region?", {}, { staysOpen: true })];
    expect(turnPrompt([...open, typed], typed)).toBe(`${OPEN}\n\nCurrent message:\n\nstaging first`);
  });

  it("lists every open card when they type while one or more wait", () => {
    const open = [askCard("c1", "Ship it?", {}, { staysOpen: true }), askCard("c2", "Which region?", {}, { staysOpen: true })];
    expect(closedAskNotes([...open, said("u1", "staging first")], "staging first", "u1")).toEqual([OPEN]);
    expect(closedAskNotes(open, "staging first")).toEqual([OPEN]);
    expect(closedAskNotes([...open, said("u1", "Yes")], "Yes", "u1")).toEqual([]);
    expect(closedAskNotes([open[0]!, said("u1", "hm")], "hm", "u1")).toEqual([ONE]);
    const ada = { botId: "bot-a", name: "Ada", color: "teal" as const };
    const grace = { botId: "bot-g", name: "Grace", color: "teal" as const };
    const room = [
      askCard("c1", "Ship it?", { from: ada }, { staysOpen: true }),
      askCard("c2", "Which region?", { from: ada }, { staysOpen: true }),
      askCard("c3", "Lunch?", { from: grace }, { staysOpen: true }),
      said("u1", "hm"),
    ];
    expect(memberClosedAskNotes(room, "bot-a")).toEqual([OPEN]);
    expect(memberClosedAskNotes(room, "bot-g")).toEqual([ONE.replace("Ship it?", "Lunch?")]);
  });

  it("tells only the asking room member, until it next speaks", () => {
    const ada = { botId: "bot-a", name: "Ada", color: "teal" as const };
    const card = askCard("c1", "Ship it?", { from: ada });
    expect(memberClosedAskNotes([card, said("u1", "hm")], "bot-a")).toEqual([CLOSED]);
    expect(memberClosedAskNotes([card, said("u1", "hm")], "bot-b")).toEqual([]);
    expect(memberClosedAskNotes([card, said("u1", "hm"), { id: "r1", at: 3, role: "bot", kind: "text", text: "ok", from: ada }], "bot-a")).toEqual([]);
    expect(memberClosedAskNotes([card], "bot-a")).toEqual([]);
  });

  it("never takes a team room teammate's line as the host's answer", () => {
    const ada = { botId: "bot-a", name: "Ada", color: "teal" as const };
    const teammate = said("u1", "hm", { author: { kind: "person", id: "p1", name: "Grace" } });
    const open = [askCard("c1", "Ship it?", { from: ada }, { staysOpen: true }), askCard("c2", "Which region?", { from: ada }, { staysOpen: true })];
    expect(memberClosedAskNotes([...open, teammate], "bot-a")).toEqual([]);
    expect(memberClosedAskNotes([askCard("c1", "Ship it?", { from: ada }), teammate], "bot-a")).toEqual([]);
    expect(closedAskNotes([askCard("c1", "Ship it?"), teammate], "hm", "u1")).toEqual([]);
  });
});

describe("skipped ask_user questions", () => {
  function watched(initial: TaskAsk[] = []) {
    const listeners: Array<(change: StoreChange) => void> = [];
    const path: Message[] = [];
    const lists = new Map<string, TaskAsk[]>([["t1", initial]]);
    const store = {
      importingSync: false,
      onChange: (listener: (change: StoreChange) => void) => (listeners.push(listener), () => {}),
      activePath: () => [...path],
      activeLeaf: () => null,
      findLastOnPath: (_threadId: string, test: (message: Message) => boolean) => path.findLast(test),
      openCards: () => undefined,
    };
    watchSkippedQuestions(store, (threadId, change) => {
      const saved = change({ asks: lists.get(threadId) });
      if (saved) lists.set(threadId, saved.asks);
    }, () => 50);
    const append = (message: Message, imported?: true) => {
      path.push(message);
      for (const listener of listeners) listener({ type: "message", threadId: "t1", message, ...(imported ? { imported } : {}) });
    };
    const patch = (message: Message) => {
      path.splice(path.findIndex((entry) => entry.id === message.id), 1, message);
      for (const listener of listeners) listener({ type: "message.patch", threadId: "t1", message });
    };
    return { store, append, patch, asks: () => lists.get("t1") };
  }
  const filed = (id: string, ask: string, at = 50): TaskAsk => ({ id, ask, status: "open", kind: "question", choices: "Yes / No", at, changedAt: at });

  it("files a card a newer card replaced", () => {
    const h = watched();
    h.append(askCard("c1", "Ship it?"));
    expect(h.asks()).toEqual([]);
    h.append(askCard("c2", "Which branch?", { at: 3 }));
    expect(h.asks()).toEqual([filed("A1", "Ship it?")]);
  });

  it("files an imported question without an options field when another follows", () => {
    const h = watched();
    h.append(askCard("c1", "Ship it?", {}, { options: undefined }), true);
    h.append(askCard("c2", "Which branch?", { at: 3 }));
    expect(h.asks()).toEqual([{ ...filed("A1", "Ship it?"), choices: undefined }]);
  });

  it("never files a card answered by typing or speaking", () => {
    for (const [options, text] of [[["Yes", "No"], "yes"], [["Yes", "No"], "after lunch"], [[], "Ship it Friday."], [["Yes", "No"], "Yes."]] as Array<[string[], string]>) {
      const h = watched();
      h.append(askCard("c1", "Ship it?", {}, { options }));
      h.append(said("u1", text));
      h.append(askCard("c2", "Next?", { at: 3 }));
      expect(h.asks()).toEqual([]);
    }
  });

  it("walks the thread only for a new question card", () => {
    const h = watched();
    const walk = vi.spyOn(h.store, "activePath");
    h.append(said("u1", "hi"));
    h.append({ id: "r1", at: 3, role: "bot", kind: "text", text: "working" });
    expect(walk).not.toHaveBeenCalled();
    h.append(askCard("c1", "Ship it?"));
    expect(walk).toHaveBeenCalledTimes(1);
  });

  it("never files an answered, tapped or dismissed card", () => {
    for (const card of [{ answered: "Yes" }, { dismissed: true }]) {
      const h = watched();
      h.append(askCard("c1", "Ship it?", {}, card));
      h.append(said("u1", "hm"));
      h.append(askCard("c2", "Next?"));
      expect(h.asks()).toEqual([]);
    }
    const tapped = watched();
    tapped.append(askCard("c1", "Ship it?"));
    tapped.append(said("u1", "Yes"));
    tapped.append(askCard("c2", "Next?"));
    expect(tapped.asks()).toEqual([]);
  });

  it("takes back a replaced card whose answer landed just after", () => {
    const h = watched();
    const card = askCard("c1", "Ship it?");
    h.append(card);
    h.append(askCard("c2", "Which branch?", { at: 3 }));
    expect(h.asks()).toHaveLength(1);
    h.patch({ ...card, card: { ...card.card!, answered: "after lunch" } });
    expect(h.asks()).toEqual([]);
  });

  it("drops a filed question once its line is taken back, on the other PC too", () => {
    const line = said("u1", "Could you send the icon? Is the build green?", { at: 10 });
    const book = (now: number) => fileLeftovers(undefined, turnLeftovers([line, said("u2", "Handle it", { at: 11 })]), now)!.asks;
    for (const importingSync of [false, true]) {
      const h = watched([...book(20), filed("A9", "Ship it?")]);
      h.store.importingSync = importingSync;
      h.patch({ ...line, steered: true });
      expect(h.asks()).toHaveLength(3);
      h.patch({ ...line, takenBack: true });
      expect(h.asks()).toEqual([filed("A9", "Ship it?")]);
    }
    const [asked, taken] = book(20);
    for (const kept of [book(5), [{ ...asked!, status: "building" as const }, { ...taken!, status: "done" as const }]]) {
      const h = watched(kept);
      h.patch({ ...line, takenBack: true });
      expect(h.asks()).toEqual(kept);
    }
  });

  it("closes an older filed question once a re-asked card is answered", () => {
    const h = watched([filed("A1", "Ship it?", 0)]);
    const card = askCard("c1", "Ship it?", { at: 10 });
    h.append(card);
    h.patch({ ...card, card: { ...card.card!, answered: "Yes" } });
    expect(h.asks()).toEqual([{ ...filed("A1", "Ship it?", 0), status: "done", changedAt: 50 }]);
  });

  it("closes a filed question once the person types its answer", () => {
    const h = watched();
    h.append(askCard("c1", "Ship it when?", {}, { staysOpen: true, options: [] }));
    h.append(askCard("c2", "Which branch?", { at: 3 }, { staysOpen: true }));
    expect(h.asks()).toEqual([{ id: "A1", ask: "Ship it when?", status: "open", kind: "question", at: 50, changedAt: 50 }]);
    h.append(said("u1", "Yes"));
    expect(h.asks()).toHaveLength(1);
    h.append(said("u2", "Re: “Ship it when?”\nFriday"));
    expect(h.asks()).toEqual([]);
  });

  describe("an answer taken back", () => {
    const day = askCard("c1", "Which day?", {}, { staysOpen: true, options: [] });
    const city = askCard("c2", "Which city?", { at: 3 }, { staysOpen: true, options: [] });
    const open: TaskAsk = { id: "A1", ask: "Which day?", status: "open", kind: "question", at: 50, changedAt: 50 };
    function closedBy(line: Message, initial?: TaskAsk[]) {
      const h = watched(initial);
      h.append(day);
      h.append(city);
      h.append(said("u0", "Seoul", { at: 9 }));
      h.append(line);
      return h;
    }

    it.each([
      ["typed", said("u1", "Friday", { at: 10 })],
      ["quoted", said("u1", "Re: “Which day?”\nFriday", { at: 10 })],
      ["linked", said("u1", "Friday", { at: 10, answersCard: "c1" })],
    ])("files the question again: %s", (_case, line) => {
      const h = closedBy(line);
      expect(h.asks()).toEqual([]);
      h.patch({ ...line, queueId: "q1", stopped: true, takenBack: true });
      expect(h.asks()).toEqual([open]);
      h.patch({ ...line, takenBack: true });
      expect(h.asks()).toEqual([open]);
    });

    it("opens a question again that was only marked done", () => {
      const line = said("u1", "Friday", { at: 10 });
      const h = closedBy(line, [{ ...open, id: "A4", at: 0, changedAt: 0 }]);
      expect(h.asks()).toMatchObject([{ id: "A4", status: "done" }]);
      h.patch({ ...line, takenBack: true });
      expect(h.asks()).toEqual([{ ...open, id: "A4", at: 0 }]);
    });

    it("files nothing for a question that is settled or stands in the chat", () => {
      const line = said("u1", "Friday", { at: 10 });
      const stopped = closedBy(line);
      stopped.patch({ ...line, stopped: true });
      expect(stopped.asks()).toEqual([]);

      const later = closedBy(line);
      later.append(said("u2", "Re: “Which day?”\nMonday", { at: 11 }));
      later.patch({ ...line, takenBack: true });
      expect(later.asks()).toEqual([]);

      const byBot = closedBy(line);
      byBot.patch({ ...day, card: { ...day.card!, answered: "Friday" } });
      byBot.patch({ ...line, takenBack: true });
      expect(byBot.asks()).toEqual([]);

      const synced = closedBy(line);
      synced.store.importingSync = true;
      synced.patch({ ...line, takenBack: true });
      expect(synced.asks()).toEqual([]);

      const newest = watched();
      newest.append(day);
      newest.append(line);
      newest.patch({ ...line, takenBack: true });
      expect(newest.asks()).toEqual([]);
    });

    it("keeps a question someone worked on as it is", () => {
      const line = said("u1", "Friday", { at: 10 });
      for (const work of [{ status: "building" as const }, { ref: "PR 2394" }, { parts: [{ ask: "Which day?", status: "open" as const, changedAt: 0 }] }]) {
        const h = closedBy(line, [{ ...open, at: 0, changedAt: 0, ...work }]);
        const kept = h.asks();
        expect(kept).toHaveLength(1);
        h.patch({ ...line, takenBack: true });
        expect(h.asks()).toEqual(kept);
      }
    });
  });

  it("files a question once while it stays open", () => {
    const h = watched();
    h.append(askCard("c1", "Ship it?"));
    h.append(askCard("c2", "ship  it?"));
    h.append(askCard("c3", "Which branch?"));
    expect(h.asks()).toEqual([filed("A1", "Ship it?")]);
  });

  it("ignores synced history and messages that close nothing", () => {
    const h = watched();
    h.append(askCard("c1", "Ship it?"));
    h.append(said("u1", "hm"), true);
    h.append({ id: "n1", at: 3, role: "user", kind: "text", text: "pane note", from: { botId: "b", name: "B", color: "teal" } });
    h.append({ id: "r1", at: 4, role: "bot", kind: "text", text: "working" });
    expect(h.asks()).toEqual([]);
    h.store.importingSync = true;
    h.append(said("u2", "hm"));
    expect(h.asks()).toEqual([]);
  });

  it("reads the transcript before the message, not with it", () => {
    expect(skippedQuestion([askCard("c1", "Ship it?")], askCard("c2", "Next?"))?.id).toBe("c1");
    expect(skippedQuestion([], askCard("c2", "Next?"))).toBeNull();
    expect(skippedQuestion([askCard("c1", "Ship it?"), said("u0", "hm")], said("u1", "hm"))).toBeNull();
  });
});
