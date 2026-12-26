import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./quick-ask.ts", async (original) => ({
  ...await original<typeof import("./quick-ask.ts")>(),
  routesQuick: vi.fn(() => true),
  answerQuick: vi.fn(async () => {}),
}));

import { createBotChatRoutes } from "./bot-chat-routes.ts";
import type { RuntimeEvent } from "./contracts.ts";
import { syncedRows, withoutTaker } from "./line-taker.ts";
import { callLinesSinceLastUserTurn, callLinesTaken } from "./live-call.ts";
import { cancelQuickAsks, quickAnswersTaken } from "./quick-ask.ts";
import { SendSequencer } from "./send-idempotency.ts";
import { drainSteeredMessages, foldQueuedSends, queueMark, _resetSteerQueue } from "./steer-queue.ts";
import { Store, type Message } from "./store.ts";
import * as recovery from "./task-recovery-flush.ts";

const CALL = { id: "c-0123456789ab" };
afterEach(() => { _resetSteerQueue(); });

type Steer = (threadId: string, prompt: string, taken: (ok: boolean) => void) => Promise<boolean>;

function harness(opts: { quick?: boolean; activeTurn?: boolean; steer?: Steer; drain?: () => void; engine?: { queueing: boolean; steerConsumed?: boolean }; note?: () => Promise<null>; callSaid?: () => boolean } = {}) {
  const store = new Store(() => ({ instanceId: "claude", model: "opus", effort: "max" as const }));
  const bot = store.createBot({}, { seedMessages: false });
  store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "earlier" });
  const steer = vi.fn<Steer>(opts.steer ?? (async () => true));
  const startTurn = vi.fn(async () => ({}));
  const noop = () => {};
  const routes = createBotChatRoutes({
    cfg: {}, threadSyncGate: { enabled: false }, store, registry: new Map([["claude", { adapter: { capabilities: opts.engine ?? { queueing: true }, steer, interruptTurn: async () => {} } }]]),
    wireBot: () => ({}), wireTask: () => ({}), sendSequencer: new SendSequencer(), startTurn, noteTalked: noop, pullSyncedThread: noop,
    resolveReplyTarget: () => undefined, ensureChatLatency: noop, markChatLatency: noop, broadcast: noop, clearUnattended: noop, resumePaneWakes: noop,
    botHasActiveTurn: () => Boolean(opts.activeTurn || store.bot(bot.id)?.busy), paneNoteTurnThreads: new Set(), busyResumeThreads: new Set(), drainQueuedSends: opts.drain ?? noop,
    routines: { activeRunForBot: () => null }, taskResumes: { forgetThread: noop }, closeOpenApprovals: noop,
    callSaid: opts.callSaid,
    ...(opts.note ? { queuePressure: { note: opts.note } } : {}),
    ...(opts.quick ? { quick: { ask: {}, accountReady: () => true } } : {}),
  } as unknown as Parameters<typeof createBotChatRoutes>[0]);
  async function send(body: object) {
    let status = 0;
    let data: Record<string, any> = {};
    const res = { writeHead: (code: number) => { status = code; }, setHeader: () => {}, end: (raw: string) => { data = JSON.parse(raw); } } as unknown as ServerResponse;
    await routes.send(Readable.from([JSON.stringify(body)]) as IncomingMessage, res, ["", bot.id] as RegExpMatchArray);
    return { status, data };
  }
  const last = () => store.activePath(bot.threadId).at(-1)!;
  return { store, bot, steer, startTurn, send, last, busy: () => store.setActivity(bot.id, "working") };
}

it("an idle order starts a turn with the call tag and the same text", async () => {
  const h = harness();
  await h.send({ text: "fix the login page", call: { ...CALL, order: true } });
  await h.send({ text: "fix the login page" });
  expect(h.startTurn.mock.calls[0]).toEqual([h.bot.id, "fix the login page", { threadId: h.bot.threadId, replyTo: undefined, sendId: undefined, call: { ...CALL, order: true }, onStored: expect.any(Function) }]);
  expect(h.startTurn.mock.calls[1]).toEqual([h.bot.id, "fix the login page", { threadId: h.bot.threadId, replyTo: undefined, sendId: undefined, call: undefined, onStored: expect.any(Function) }]);
});

it.each([true, false])("saves the lines a message brings before its turn starts, and starts none when the call takes no more (%s)", async (taken) => {
  const callSaid = vi.fn(() => taken);
  const h = harness({ callSaid });
  const said = { callId: CALL.id, lines: [{ id: "l1", who: "user", text: "My notebook is blue." }] };
  expect((await h.send({ text: "fix the login page", said })).status).toBe(taken ? 202 : 403);
  expect(callSaid).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: h.bot.id }), h.bot.threadId, said);
  expect(h.startTurn).toHaveBeenCalledTimes(taken ? 1 : 0);
  if (taken) expect(callSaid.mock.invocationCallOrder[0]!).toBeLessThan(h.startTurn.mock.invocationCallOrder[0]!);
});

it("keeps a reviewed send through queue drain without accepting reply evidence from the caller", async () => {
  const h = harness();
  h.busy();
  const sendId = "openai-" + crypto.randomUUID();
  const call = { ...CALL, order: true };
  const spoof = { voiceAnswer: { answerIds: ["old"] }, replySource: "final_answer", replyTurnId: "old" };
  const { data } = await h.send({ text: "How many?", sendId, deliver: "after", call: { ...call, ...spoof }, ...spoof });
  h.store.setActivity(h.bot.id, "idle");
  const run = vi.fn();
  drainSteeredMessages(h.store, run);
  const row = h.last();
  expect(row).toMatchObject({ sendId, queueId: data.queueId, text: "How many?" });
  expect(row.call).toEqual(call);
  expect(JSON.stringify(row)).not.toMatch(/voiceAnswer|replySource|replyTurnId/);
  expect(run).toHaveBeenCalledWith(h.bot.id, h.bot.threadId, row.text, row, [row.id]);
});

it("a steered order keeps the tag; the steer prompt is byte-identical", async () => {
  const h = harness();
  h.busy();
  expect((await h.send({ text: "also run the tests", call: { ...CALL, order: true } })).data.steered).toBe(true);
  expect(h.last().call).toEqual({ ...CALL, order: true });
  await h.send({ text: "also run the tests" });
  expect(JSON.stringify(h.last())).not.toContain("\"call\"");
  const prompts = h.steer.mock.calls.map((call) => (call as unknown[])[1]);
  expect(prompts[0]).toBe(prompts[1]);
});

it("a request to the OpenAI voice joins the running turn like a typed line, with the note to answer it now", async () => {
  const h = harness();
  h.busy();
  expect((await h.send({ text: "how is it going?", sendId: "openai-" + crypto.randomUUID(), call: { ...CALL, order: true } })).data.steered).toBe(true);
  expect(h.last()).toMatchObject({ text: "how is it going?", steered: true, call: { ...CALL, order: true } });
  expect(h.steer.mock.calls[0]![1]).toMatch(/^\[Wink note, .*Answer it now in one short line.*\]\n\nhow is it going\?$/s);
});

it.each([
  ["an engine that takes no line", { engine: { queueing: false } }],
  ["a turn that ends as the line is handed in", { steer: async (_threadId: string, _prompt: string, taken: (ok: boolean) => void) => { taken(false); return true; } }],
])("a request to the OpenAI voice keeps one turn of its own behind %s", async (_name, opts) => {
  const h = harness(opts);
  h.busy();
  const sendId = "openai-" + crypto.randomUUID();
  const { data } = await h.send({ text: "how is it going?", sendId, call: { ...CALL, order: true } });
  expect(data.queued).toBe(true);
  expect(foldQueuedSends(h.store, h.bot.id, h.bot.threadId, queueMark(), undefined, true)).toEqual([]);
  h.store.setActivity(h.bot.id, "idle");
  const run = vi.fn();
  drainSteeredMessages(h.store, run);
  expect(run).toHaveBeenCalledExactlyOnceWith(h.bot.id, h.bot.threadId, "how is it going?", expect.objectContaining({ sendId }), [h.last().id]);
  expect(h.store.activePath(h.bot.threadId).filter(row => row.sendId === sendId)).toHaveLength(1);
});

it("a queued order keeps the tag through drain and fold", async () => {
  const h = harness();
  h.busy();
  expect((await h.send({ text: "then deploy", deliver: "after", call: { ...CALL, order: true } })).data.queued).toBe(true);
  h.store.setActivity(h.bot.id, "idle");
  const run = vi.fn();
  drainSteeredMessages(h.store, run);
  expect(h.last()).toMatchObject({ text: "then deploy", call: { ...CALL, order: true } });
  expect(run).toHaveBeenCalledWith(h.bot.id, h.bot.threadId, "then deploy", expect.objectContaining({ call: { ...CALL, order: true } }), [h.last().id]);
});

it("a held send while the thread is still releasing keeps the tag, folded into the next turn", async () => {
  const h = harness({ activeTurn: true });
  const mark = queueMark();
  expect((await h.send({ text: "go", call: { ...CALL, order: true } })).data.queued).toBe(true);
  expect(foldQueuedSends(h.store, h.bot.id, h.bot.threadId, mark)).toEqual(["go"]);
  expect(h.last()).toMatchObject({ text: "go", steered: true, call: { ...CALL, order: true } });
});

it("orders skip Quick answers; asks and plain sends take them", async () => {
  const h = harness({ quick: true });
  h.busy();
  expect((await h.send({ text: "fix it", call: { ...CALL, order: true } })).data.quick).toBeUndefined();
  expect(h.last()).toMatchObject({ steered: true, call: { ...CALL, order: true } });
  expect(h.last().quick).toBeUndefined();
  expect((await h.send({ text: "what are you doing?", call: { ...CALL, ask: true } })).data.quick).toBe(true);
  expect(h.last()).toMatchObject({ quick: { state: "asked" }, call: { ...CALL, ask: true } });
  expect((await h.send({ text: "how far along?" })).data.quick).toBe(true);
});

it("a steered call send carries the call lines since the last user turn", async () => {
  const h = harness();
  h.store.appendMessage(h.bot.threadId, { role: "user", kind: "text", text: "Can you check the build?", call: CALL });
  h.store.appendMessage(h.bot.threadId, { role: "bot", kind: "text", text: "Let me check.", call: { ...CALL, voice: true } });
  h.busy();
  await h.send({ text: "Check the build.", call: { ...CALL, ask: true } });
  await h.send({ text: "plain" });
  const [spoken, plain] = h.steer.mock.calls.map((call) => call[1]);
  expect(spoken).toContain("Person: Can you check the build?\nVoice: Let me check.");
  expect(spoken!.endsWith("Check the build.")).toBe(true);
  expect(plain).not.toContain("Person:");
});

it("a call steer the engine dropped before the receipt goes down the queue", async () => {
  const h = harness({ steer: async (_threadId, _prompt, taken) => { taken(false); return true; } });
  h.busy();
  const { data } = await h.send({ text: "check the build", call: { ...CALL, order: true } });
  expect(data.queued).toBe(true);
  expect(h.last().text).toBe("earlier");
});

it("a call steer dropped after it was recorded goes down the queue once, on its own row", async () => {
  let taken!: (ok: boolean) => void;
  const drain = vi.fn();
  const h = harness({ steer: async (_threadId, _prompt, cb) => { taken = cb; return true; }, drain });
  h.busy();
  expect((await h.send({ text: "check the build", sendId: "send-call-0000000001", call: { ...CALL, order: true } })).data.steered).toBe(true);
  taken(false);
  taken(false);
  expect(drain).toHaveBeenCalledTimes(1);
  expect(h.last()).toMatchObject({ text: "check the build", call: { ...CALL, order: true } });
  expect(h.last().steered).toBeUndefined();
  expect(h.last().queued).toBe(true);
  h.store.setActivity(h.bot.id, "idle");
  const run = vi.fn();
  drainSteeredMessages(h.store, run);
  expect(run).toHaveBeenCalledTimes(1);
  expect(h.store.activePath(h.bot.threadId).filter((row) => row.text === "check the build")).toHaveLength(1);
  expect(h.last().queued).toBeUndefined();
});

it("a call steer dropped after Stop stays stopped", async () => {
  let taken!: (ok: boolean) => void;
  const drain = vi.fn();
  const h = harness({ steer: async (_threadId, _prompt, cb) => { taken = cb; return true; }, drain });
  h.busy();
  await h.send({ text: "check the build", call: { ...CALL, order: true } });
  cancelQuickAsks(h.store, h.bot.id, [h.bot.threadId]);
  taken(false);
  expect(drain).not.toHaveBeenCalled();
  expect(h.last().steered).toBe(true);
});

it("a call steer taken as the turn ended is recorded, not refused", async () => {
  let h!: ReturnType<typeof harness>;
  h = harness({ steer: async () => { h.store.setActivity(h.bot.id, "idle"); return true; } });
  h.busy();
  const { status, data } = await h.send({ text: "check the build", call: { ...CALL, order: true } });
  expect(status).toBe(202);
  expect(data.steered).toBe(true);
  expect(h.last()).toMatchObject({ text: "check the build", steered: true });
});

describe("spoken words reach the bot once", () => {
  const CLAUDE = { queueing: true, steerConsumed: true };
  type Harness = ReturnType<typeof harness>;
  const say = (h: Harness, text: string, call = CALL) => h.store.appendMessage(h.bot.threadId, { role: "user", kind: "text", text, call });
  const rows = (h: Harness) => h.store.activePath(h.bot.threadId);
  const joined = (h: Harness) => h.steer.mock.calls.map((call) => call[1]);
  const event = (h: Harness, type: "content.delta" | "turn.completed") => quickAnswersTaken(h.store, { threadId: h.bot.threadId, type } as RuntimeEvent);
  /** A full turn as startTurn builds it: the typed line's row first, then the lines before it. */
  function turn(h: Harness, row: Message = h.store.appendMessage(h.bot.threadId, { role: "user", kind: "text", text: "next" }), ends: "content.delta" | "turn.completed" = "content.delta") {
    const block = callLinesSinceLastUserTurn(rows(h), new Set([row.id]), undefined, h.bot.threadId).join("\n");
    event(h, ends);
    return block;
  }
  const reads: Steer = async (_threadId, _prompt, taken) => { taken(true); return true; };

  it.each([
    ["an engine that says when it read the line", CLAUDE, reads],
    ["an engine that cannot tell", { queueing: true }, undefined],
  ])("a typed line joining a running answer brings them, and the next turn does not repeat them (%s)", async (_name, engine, steer) => {
    const h = harness({ engine, steer });
    h.busy();
    say(h, "The blue one, please.");
    await h.send({ text: "go on" });
    expect(joined(h)[0]).toContain("Person: The blue one, please.");
    expect(joined(h)[0]!.endsWith("go on")).toBe(true);
    expect(turn(h)).toBe("");
  });

  it("a line an engine took without telling when it read it is saved as heard", async () => {
    const h = harness({ engine: { queueing: true } });
    h.busy();
    const { id } = say(h, "The blue one, please.");
    await h.send({ text: "go on" });
    const saved = new Store(() => ({ instanceId: "claude", model: "opus" }));
    expect(saved.activePath(h.bot.threadId).find((row) => row.id === id)?.takenBy).toBe(h.bot.id);
  });

  it.each([["content.delta", false], ["turn.completed", true]] as const)("after %s, another carrier hears them: %s", (type, heard) => {
    const h = harness();
    const { id } = say(h, "The blue one, please.");
    turn(h, undefined, type);
    expect(Boolean(h.store.row(h.bot.threadId, id)?.takenBy)).toBe(!heard);
    const left = callLinesSinceLastUserTurn(rows(h).filter((row) => row.call), new Set(), undefined, {}).join();
    expect(left.includes("The blue one")).toBe(heard);
  });

  it("a typed line joining a running answer brings only what came after the session's last row", async () => {
    const h = harness();
    h.busy();
    h.store.markProviderSessionBound(h.bot.id, h.bot.threadId, say(h, "The blue one, please.").id);
    say(h, "And the green one.");
    await h.send({ text: "go on" });
    expect(joined(h)[0]).toContain("And the green one.");
    expect(joined(h)[0]).not.toContain("The blue one");
  });

  it("a dropped line back in the queue does not hide them", async () => {
    let settle!: (taken: boolean) => void;
    const h = harness({ engine: CLAUDE, steer: async (_threadId, _prompt, taken) => { settle = taken; return true; } });
    h.busy();
    say(h, "The blue one, please.");
    await h.send({ text: "go on" });
    settle(false);
    expect(h.last().queued).toBe(true);
    expect(callLinesSinceLastUserTurn(rows(h), new Set(), undefined, {}).join()).toContain("The blue one");
  });

  it("two calls with a typed line between bring each call's words once", async () => {
    const h = harness({ engine: CLAUDE, steer: reads });
    h.busy();
    say(h, "First call.");
    await h.send({ text: "one" });
    say(h, "Second call.", { id: "c-ba9876543210" });
    await h.send({ text: "two" });
    expect(joined(h)[0]).toContain("First call.");
    expect(joined(h)[1]).toContain("Second call.");
    expect(joined(h)[1]).not.toContain("First call.");
    expect(turn(h)).toBe("");
  });

  it("words said while a joined line is on its way go with the next one, never lost behind its row", async () => {
    const taken: Array<(ok: boolean) => void> = [];
    const h = harness({ engine: CLAUDE, steer: async (_threadId, _prompt, cb) => { taken.push(cb); return true; } });
    h.busy();
    say(h, "Before.");
    await h.send({ text: "one" });
    say(h, "After.");
    await h.send({ text: "two" });
    expect(joined(h)[1]).toContain("After.");
    expect(joined(h)[1]).not.toContain("Before.");
    taken.forEach((take) => take(true));
    expect(turn(h)).toBe("");
  });

  it("a call that ends while a typed line counts the helpers brings its words once", async () => {
    let end = () => {};
    const h = harness({ engine: CLAUDE, steer: reads, note: async () => { end(); return null; } });
    h.busy();
    say(h, "The blue one, please.");
    end = () => {
      const carrier = {};
      callLinesSinceLastUserTurn(rows(h), new Set(), undefined, carrier);
      callLinesTaken(h.store, h.bot.threadId, carrier, true);
    };
    await h.send({ text: "go on" });
    expect(h.steer).toHaveBeenCalledOnce();
    expect(joined(h)[0]).not.toContain("The blue one");
  });

  it("a joined line the engine dropped leaves them for the next turn", async () => {
    const h = harness({ engine: CLAUDE, steer: async (_threadId, _prompt, taken) => { taken(false); return true; } });
    h.busy();
    say(h, "The blue one, please.");
    expect((await h.send({ text: "go on" })).data.queued).toBe(true);
    expect(turn(h)).toContain("Person: The blue one, please.");
  });

  it.each([["Codex behind a queued line", { queueing: true }, { deliver: "after" }], ["Gemini, which takes no line mid-answer", { queueing: false }, {}]])("a call while the typed line waits rides its turn (%s)", async (_name, engine, body) => {
    const h = harness({ engine });
    h.busy();
    expect((await h.send({ text: "go on", ...body })).data.queued).toBe(true);
    say(h, "The blue one, please.");
    h.store.setActivity(h.bot.id, "idle");
    drainSteeredMessages(h.store, vi.fn());
    expect(turn(h, h.last())).toContain("Person: The blue one, please.");
    expect(turn(h)).toBe("");
    expect(h.steer).not.toHaveBeenCalled();
  });

  it("a turn that died before its first word leaves them for its retry", () => {
    const h = harness();
    say(h, "The blue one, please.");
    const row = h.store.appendMessage(h.bot.threadId, { role: "user", kind: "text", text: "next" });
    expect(turn(h, row, "turn.completed")).toContain("The blue one");
    expect(turn(h, row)).toContain("The blue one");
  });

  it.each([
    ["a new line after a turn that failed before its first word brings them", false, "turn.completed", "The blue one"],
    ["a new line after a turn that failed later does not", false, "content.delta", undefined],
    ["a new line after a replay that failed later does not", true, "content.delta", undefined],
  ] as const)("%s", (_name, replayed, ends, brings) => {
    const h = harness();
    const { threadId } = h.bot;
    const index = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
    const lines = index.match(/(?: {2}const (?:unheard|spokenLines) = .*\n)* {2}const callLines = .*/)![0];
    const start = (row: Message, priorTaskPacket: object | null, replaysTranscript = false) => new Function("scope", `with (scope) { ${lines}\n return callLines; }`)({
      routineTurn: false, priorTaskPacket, activeMessages: rows(h), skipTranscript: new Set([row.id]), task: {}, threadId, replaysTranscript, ...recovery, callLinesSinceLastUserTurn,
    }).join("\n") as string;
    say(h, "The blue one, please.");
    const failed = h.store.appendMessage(threadId, { role: "user", kind: "text", text: "next" });
    start(failed, null, replayed);
    event(h, ends);
    const again = h.store.appendMessage(threadId, { role: "user", kind: "text", text: "try again" });
    const block = start(again, { instructionId: failed.id });
    if (brings) expect(block).toContain(brings);
    else expect(block).toBe("");
  });

  it("a restart between the call and the typed line keeps both the words and what was taken", async () => {
    const h = harness({ engine: CLAUDE, steer: reads });
    h.busy();
    say(h, "First call.");
    await h.send({ text: "one" });
    say(h, "Second call.");
    const saved = new Store(() => ({ instanceId: "claude", model: "opus", effort: "max" as const })).activePath(h.bot.threadId);
    const block = callLinesSinceLastUserTurn(saved, new Set(), undefined, "after restart").join("\n");
    expect(block).toContain("Second call.");
    expect(block).not.toContain("First call.");
  });

  it("a quick answer in the middle does not hide them", async () => {
    const h = harness({ engine: CLAUDE, steer: reads });
    h.busy();
    say(h, "The blue one, please.");
    const ask = h.store.appendMessage(h.bot.threadId, { role: "user", kind: "text", text: "how far?", quick: { state: "asked" } });
    h.store.appendMessage(h.bot.threadId, { role: "bot", kind: "text", text: "Halfway.", quick: { state: "answer", askId: ask.id } });
    await h.send({ text: "go on" });
    expect(joined(h)[0]).toContain("Person: The blue one, please.");
    expect(turn(h)).toBe("");
  });

  it("a second PC: its copy carries no mark, and an echo of that copy leaves the mark here", async () => {
    const h = harness({ engine: CLAUDE, steer: reads });
    h.busy();
    say(h, "The blue one, please.");
    await h.send({ text: "go on" });
    const there = rows(h).map(withoutTaker);
    expect(callLinesSinceLastUserTurn(there, new Set(), undefined, "other PC").join()).toContain("The blue one");
    expect(callLinesSinceLastUserTurn(syncedRows(there, rows(h)), new Set(), undefined, "here")).toEqual([]);
  });

  it("a joined line reads back only to the last turn on a chat of 600,000 rows", () => {
    const row = (id: number, rest: object = {}) => ({ id: String(id), role: "bot", kind: "text", text: "old", at: id, ...rest }) as Message;
    const chat = Array.from({ length: 600_000 }, (_, id) => row(id));
    chat.push(row(600_000, { role: "user", text: "start" }), row(600_001, { role: "user", text: "Blue.", call: CALL }), row(600_002), row(600_003, { role: "user", text: "joined", steered: true }));
    let read = 0;
    const counted = new Proxy(chat, { get: (target, key, self) => { if (typeof key === "string" && /^\d+$/.test(key)) read++; return Reflect.get(target, key, self); } });
    expect(callLinesSinceLastUserTurn(counted, new Set(), undefined, "counted").join()).toContain("Person: Blue.");
    expect(read).toBe(4);
  });
});
