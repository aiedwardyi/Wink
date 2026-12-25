// Counts every typed line in against every time an engine reads it, over random orders of what a person and an engine do.
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";

import { afterEach, expect, it, vi } from "vitest";
import { createBotChatRoutes } from "./bot-chat-routes.ts";
import type { ModelSelection } from "./contracts.ts";
import { SendSequencer } from "./send-idempotency.ts";
import { _resetSteerQueue, drainSteeredMessages, foldQueuedSends, initializeSteerQueue, queueMark, waitingSends } from "./steer-queue.ts";
import { Store, type Message } from "./store.ts";

type Consumed = (taken: boolean, afterReply?: boolean) => void;
type Pending = { text: string; consumed: Consumed; answer?: (taken: boolean) => void };

// how each engine takes a line: a receipt that can come late, an answer only once it was read, or no line at all in a turn
const ENGINES = { claude: "receipt", codex: "receipt", grok: "answer", gemini: "none", muse: "none" } as const;
type Engine = keyof typeof ENGINES;
const names = Object.keys(ENGINES) as Engine[];
const pick = (engine: Engine): ModelSelection => ({ instanceId: engine, model: engine + "-model" });
const lines = (text: string) => [...text.matchAll(/line-(\d+)-/g)].map((match) => Number(match[1]));

function random(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) % below;
  };
}

afterEach(_resetSteerQueue);

async function play(seed: number) {
  const next = random(seed);
  const first = names[seed % names.length]!;
  let store = new Store(() => pick(first));
  const { id: botId, threadId } = store.createBot({}, { seedMessages: false });
  store.messagesFor(threadId);
  const reads = new Map<number, Engine[]>();
  const picked = new Map<number, string>();
  const back = new Set<number>();
  const stopped = new Set<number>();
  let turn: { engine: Engine; auto: boolean; pending: Pending[]; at: number } | undefined;
  let quitting = false;
  let count = 0;
  let turns = 0;
  const trace: string[] = [];

  const read = (text: string) => { trace.push(`${turn!.engine} reads ${lines(text)}`); for (const id of lines(text)) reads.set(id, [...(reads.get(id) ?? []), turn!.engine]); };
  const begin = (text: string) => {
    turn = { engine: store.bot(botId)!.modelSelection.instanceId as Engine, auto: store.bot(botId)!.autoApprove === true, pending: [], at: ++turns };
    store.setActivity(botId, "working", threadId);
    read(text);
    for (const prompt of foldQueuedSends(store, botId, threadId, queueMark())) read(prompt);
  };
  const startTurn = async (_botId: string, text: string, opts?: { userMessage?: Message; sendId?: string; queuedModel?: ModelSelection }) => {
    if (opts?.queuedModel) store.patchBot(botId, { modelSelection: opts.queuedModel });
    const message = opts?.userMessage ?? store.appendMessage(threadId, { role: "user", kind: "text", text, sendId: opts?.sendId });
    begin(text);
    return { message };
  };
  const drain = () => {
    if (quitting || turn) return;
    drainSteeredMessages(store, (bot, _thread, prompt, row) => void startTurn(bot, prompt, { userMessage: row ?? undefined, queuedModel: row?.turnModel }));
  };
  const steer = async (_thread: string, text: string, consumed: Consumed, opts?: { approval?: "ask" | "auto" }) => {
    if (!turn || (opts?.approval === "ask" && turn.auto) || next(8) === 0) return false;
    if (ENGINES[turn.engine] === "answer") return new Promise<boolean>((answer) => { turn!.pending.push({ text, consumed, answer }); });
    if (next(8) === 0) consumed(false);
    else turn.pending.push({ text, consumed });
    return true;
  };
  const tell = (pending: Pending, taken: boolean) => {
    if (taken) read(pending.text);
    if (taken || !pending.answer) pending.consumed(taken);
    pending.answer?.(taken);
  };
  const adapter = (engine: Engine) => ({ provider: engine, capabilities: { queueing: ENGINES[engine] !== "none", steerConsumed: true }, steer, interruptTurn: async () => {} });
  const instances = new Map(names.map((engine) => [engine as string, { instanceId: engine, driverKind: engine === "claude" ? "claudeAgent" : engine, adapter: adapter(engine), generateText: async () => "" }]));
  const noop = () => {};
  const open = () => createBotChatRoutes({
    cfg: {}, threadSyncGate: { enabled: false }, store, registry: instances, wireBot: () => ({}), wireTask: () => ({}),
    instanceForBot: (bot: { modelSelection: ModelSelection }) => instances.get(bot.modelSelection.instanceId),
    sendSequencer: new SendSequencer(), startTurn, noteTalked: noop, pullSyncedThread: noop, resolveReplyTarget: () => undefined,
    ensureChatLatency: noop, markChatLatency: noop, broadcast: noop, clearUnattended: noop, resumePaneWakes: noop,
    botHasActiveTurn: () => Boolean(store.bot(botId)?.busy), paneNoteTurnThreads: new Set(), busyResumeThreads: new Set(), drainQueuedSends: drain,
    routines: { activeRunForBot: () => null }, taskResumes: { forgetThread: noop }, closeOpenApprovals: noop,
    turnStartClaims: new Map(), dispatchedAt: () => turn?.at, quitting: () => quitting,
    bumpTurnEpoch: () => 1, markThreadInterrupted: noop, flushInterruptedTask: noop, releaseInterruptedBot: noop,
    quick: { ask: async () => ({ route: "handoff", ms: 1 }), accountReady: () => true, usage: { start: noop, settle: noop } },
  } as unknown as Parameters<typeof createBotChatRoutes>[0]);
  let routes = open();
  const call = async (route: "send" | "interrupt", body: object) => {
    let data: { cancelled?: boolean; returned?: Array<{ text: string }> } = {};
    const res = { writeHead: noop, end: (raw: string) => { data = JSON.parse(raw); } } as unknown as ServerResponse;
    await routes[route](Readable.from([JSON.stringify(body)]) as IncomingMessage, res, ["", botId] as unknown as RegExpMatchArray);
    return data;
  };
  const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((done) => setImmediate(done)); };
  const posts: Array<Promise<unknown>> = [];

  const send = () => {
    const id = count++;
    const bot = store.bot(botId)!;
    picked.set(id, (bot.pendingModelSelection ?? bot.modelSelection).instanceId);
    const text = next(3) ? `line-${id}- use the blue logo` : `what port is in line-${id}- of the config?`;
    posts.push(call("send", { text, sendId: `send-lines-${String(id).padStart(10, "0")}`, threadId, ...(next(6) ? {} : { deliver: "after" }) })
      .then((data) => { if (data.cancelled) back.add(id); }));
  };
  const end = (dropped: (pending: Pending) => void = (pending) => tell(pending, false)) => {
    const pending = turn?.pending ?? [];
    for (const line of pending) dropped(line);
    turn = undefined;
    const held = store.bot(botId)?.pendingModelSelection;
    if (held) store.patchBot(botId, { modelSelection: held, pendingModelSelection: undefined });
    store.setActivity(botId, "idle");
  };
  const actions = {
    send, sendAgain: send, sendMore: send,
    sendNow: () => {
      const held = waitingSends()[threadId] ?? [];
      const line = held[next(held.length || 1)];
      if (line) posts.push(call("send", { text: line.text, sendId: line.sendId, queueId: line.queueId, threadId }));
    },
    read: () => { for (const pending of turn?.pending.splice(0) ?? []) tell(pending, true); },
    finish: () => { actions.read(); end(); drain(); },
    drop: () => { end(); drain(); },
    // the engine gives one line back while its turn goes on
    lose: () => { const pending = turn?.pending.shift(); if (pending) tell(pending, false); },
    model: () => {
      const other = pick(names[next(names.length)]!);
      store.patchBot(botId, turn ? { pendingModelSelection: other } : { modelSelection: other });
    },
    mode: () => { store.patchBot(botId, { autoApprove: !store.bot(botId)!.autoApprove }); },
    stop: async () => {
      if (!turn) return;
      const waiting = store.messagesFor(threadId).filter((row) => row.queued);
      const held = waitingSends()[threadId] ?? [];
      const handoffs = store.messagesFor(threadId).filter((row) => row.quick?.state === "handoff" && held.some((line) => line.queueId === row.queueId));
      const { returned = [] } = await call("interrupt", {});
      for (const row of handoffs) {
        const kept = store.row(threadId, row.id);
        expect(kept?.stopped).toBe(true);
        expect(kept?.quick).toBeUndefined();
        expect(returned.some((line) => line.text === row.text)).toBe(false);
      }
      for (const row of [...waiting, ...handoffs]) for (const id of lines(row.text ?? "")) stopped.add(id);
      for (const line of returned) for (const id of lines(line.text)) back.add(id);
      for (const pending of turn.pending) if (!pending.answer) for (const id of lines(pending.text)) stopped.add(id);
      end();
      drain();
    },
    restart: async () => {
      await settle();
      const cut = turn;
      quitting = true;
      end();
      await settle();
      store.flushSaves();
      store = new Store(() => pick(first));
      store.messagesFor(threadId);
      initializeSteerQueue(store);
      quitting = false;
      routes = open();
      // the cut-off turn goes on, on its own engine, with the lines it took
      if (cut) store.patchBot(botId, { modelSelection: pick(cut.engine) });
      const carried = cut?.pending.filter((pending) => store.messagesFor(threadId).some((row) => row.steered && lines(row.text ?? "").some((id) => lines(pending.text).includes(id)))) ?? [];
      if (cut) begin(carried.map((pending) => pending.text).join("\n"));
      else drain();
    },
  };
  const deck = Object.entries(actions);
  for (let step = 0; step < 40; step++) {
    const [name, act] = deck[next(deck.length)]!;
    trace.push(`${name} ${count}`);
    await act();
    if (next(3)) await settle();
  }
  for (let round = 0; round < 200 && (turn || waitingSends()[threadId]?.length || round < 2); round++) {
    await settle();
    actions.finish();
  }
  await Promise.all(posts);

  const bad = [...picked].flatMap(([id, engine]) => {
    const by = reads.get(id) ?? [];
    const found = store.messagesFor(threadId).filter((row) => row.role === "user" && lines(row.text ?? "").includes(id));
    const rows = found.length;
    // a question the fast reply handed on keeps its row when Stop gives its words back
    const right = back.has(id) ? !by.length && found.every((row) => row.quick) : by.length === 1 ? by[0] === engine && rows === 1 : !by.length && stopped.has(id);
    return right ? [] : [{ seed, line: id, sentTo: engine, readBy: by, rows, back: back.has(id), stopped: stopped.has(id) }];
  });
  const once = [...picked.keys()].filter((id) => reads.get(id)?.length === 1).length;
  if (bad.length) console.log(trace.join(" / "), JSON.stringify(waitingSends()));
  return { bad, sent: picked.size, once, back: back.size, stopped: [...stopped].filter((id) => !reads.has(id) && !back.has(id)).length };
}

it("reads every typed line once, or hands it back on Stop, whatever happens in between", { timeout: 120_000 }, async () => {
  vi.spyOn(console, "info").mockImplementation(() => {});
  const total = { sent: 0, once: 0, back: 0, stopped: 0 };
  for (let seed = 1; seed <= 25; seed++) {
    const { bad, ...sums } = await play(seed);
    expect(bad).toEqual([]);
    for (const key of Object.keys(total) as Array<keyof typeof total>) total[key] += sums[key];
    _resetSteerQueue();
  }
  console.log("lines", JSON.stringify(total));
  expect(total.once + total.back + total.stopped).toBe(total.sent);
  expect(total.once).toBeGreaterThan(total.sent / 2);
});
