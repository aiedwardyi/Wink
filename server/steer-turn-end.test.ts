// A line sent in the moment a turn ends: the engine says "I have it" and the turn is over before that answer is back.
import { readFileSync, writeFileSync } from "node:fs";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { join } from "node:path";

import { afterEach, expect, it, vi } from "vitest";
import { createBotChatRoutes } from "./bot-chat-routes.ts";
import * as cold from "./cold-thread.ts";
import { DATA_DIR } from "./config.ts";
import { syncedRow, withoutTaker } from "./line-taker.ts";
import { createQueuePressure, QUEUE_PRESSURE_WORKER_NOTE } from "./queue-pressure.ts";
import { cancelQuickAsks } from "./quick-ask.ts";
import { SendSequencer } from "./send-idempotency.ts";
import { _resetSteerQueue, cancelQueuedSends, cancelSteeredMessage, drainSteeredMessages, initializeSteerQueue, rewordQueuedSend, waitingSends } from "./steer-queue.ts";
import { Store, type Message } from "./store.ts";
import { syncHold } from "./sync-hold.ts";
import { unsettledRequest } from "./task-recovery-flush.ts";

afterEach(() => {
  _resetSteerQueue();
  syncHold.reset();
});

const selection = () => ({ instanceId: "claude", model: "opus", effort: "max" as const });
type Consumed = (taken: boolean, afterReply?: boolean, unproven?: boolean) => void;

/** One bot in the middle of a turn, and the app's POST /api/bots/:id/messages. */
function chat(steer: (store: Store, botId: string, text: string, consumed: Consumed) => Promise<boolean>, extra: Partial<Parameters<typeof createBotChatRoutes>[0]> = {}, provider = "claudeAgent") {
  type Deps = Parameters<typeof createBotChatRoutes>[0];
  const store = new Store(selection);
  const { id: botId, threadId } = store.createBot({}, { seedMessages: false });
  store.setActivity(botId, "working", threadId);
  const noop = () => {};
  /** Every time the AI is handed the person's words: into the running turn, or as a turn of its own. */
  const handed: string[] = [];
  const startTurn: Deps["startTurn"] = async (_botId, text, opts) => {
    handed.push(`own turn: ${opts?.userMessage?.text ?? text}`);
    return { message: opts?.userMessage ?? store.appendMessage(threadId, { role: "user", kind: "text", text, sendId: opts?.sendId }) };
  };
  const drain = () => drainSteeredMessages(store, (bot, _thread, prompt, row) => void startTurn(bot, prompt, { userMessage: row ?? undefined }));
  const deps: Partial<Deps> = {
    store, sendSequencer: new SendSequencer(), cfg: {} as Deps["cfg"], threadSyncGate: { enabled: false } as Deps["threadSyncGate"],
    botHasActiveTurn: () => Boolean(store.bot(botId)?.busy), resolveReplyTarget: () => undefined,
    noteTalked: noop, pullSyncedThread: noop, clearUnattended: noop, resumePaneWakes: noop,
    paneNoteTurnThreads: new Set(), busyResumeThreads: new Set(), drainQueuedSends: drain,
    ensureChatLatency: noop, markChatLatency: noop, clientMessage: (m) => m, startTurn,
    instanceForBot: () => ({
      adapter: {
        provider,
        capabilities: { queueing: true, steerConsumed: true },
        interruptTurn: async () => {},
        steer: async (_thread: string, text: string, consumed: Consumed) => {
          const taken = await steer(store, botId, text, consumed);
          if (taken) handed.push(`running turn: ${text.split("\n").at(-1)}`);
          return taken;
        },
      },
    }) as never,
    ...extra,
  };
  const routes = createBotChatRoutes(deps as Deps);
  async function post(body: { text: string; sendId?: string; queueId?: string; deliver?: "after" }) {
    const req = new IncomingMessage(new Socket());
    req.push(Buffer.from(JSON.stringify({ threadId, ...body })));
    req.push(null);
    const res = new ServerResponse(req);
    const end = vi.spyOn(res, "end").mockReturnValue(res);
    try {
      await routes.send(req, res, ["", botId] as unknown as RegExpMatchArray);
    } catch (error) {
      // server/index.ts answers a thrown { status } with that status and { error }
      return { status: (error as { status?: number }).status ?? 500, error: (error as Error).message };
    }
    const data: { message?: Message; steered?: boolean; queued?: boolean; error?: string } = JSON.parse(String(end.mock.calls[0]![0]));
    return { status: res.statusCode, ...data };
  }
  const rows = (text: string) => store.messagesFor(threadId).filter((row) => row.role === "user" && row.text === text);
  return { store, botId, threadId, handed, post, rows, drain, routes };
}

const line = { text: "use the blue logo", sendId: "send-turn-end-0000000001" };

it.each([["note", true], ["note", false], ["receipt", true], ["receipt", false]] as const)("only this chat's Stop cancels a line waiting for the %s (stopped here: %s)", async (when, here) => {
  const steer = vi.fn(async () => true);
  const stopped: string[] = [];
  const stop = async () => {
    const req = new IncomingMessage(new Socket());
    req.push(null);
    const res = new ServerResponse(req);
    vi.spyOn(res, "end").mockReturnValue(res);
    await app.routes.interrupt(req, res, ["", app.botId] as unknown as RegExpMatchArray);
    expect(res.statusCode).toBe(200);
  };
  const stops = async () => {
    if (here) await stop();
    app.store.setActivity(app.botId, "working", other.threadId);
    await stop();
  };
  const noop = () => {};
  const app = chat(steer, {
    routines: { activeRunForBot: () => null } as never, taskResumes: { forgetThread: noop } as never, turnStartClaims: new Map(),
    onStop: (_bot, id) => stopped.push(id), dispatchedAt: () => 1, bumpTurnEpoch: () => 1,
    markThreadInterrupted: noop, flushInterruptedTask: () => null, releaseInterruptedBot: noop, closeOpenApprovals: noop,
    queuePressure: { note: async () => { if (when === "note") await stops(); return null; } },
  });
  const other = app.store.createTask(app.botId, "Other", false)!;
  const lookup = when === "receipt" ? vi.spyOn(cold, "sentRow").mockImplementationOnce(async () => { await stops(); return undefined; }) : undefined;
  const sent = await app.post(line).finally(() => lookup?.mockRestore());
  expect(stopped).toEqual(here ? [app.threadId, other.threadId] : [other.threadId]);
  expect({ sent, calls: steer.mock.calls.length }).toMatchObject(here ? { sent: { cancelled: true }, calls: 0 } : { sent: { steered: true }, calls: 1 });
});

it.each([false, true])("rejects a late acknowledgement after deletion even with an early read (%s)", async (read) => {
  const app = chat(async (store, botId, _text, consumed) => {
    if (read) consumed(true);
    store.setActivity(botId, "idle");
    expect(store.deleteBot(botId)).toBe(true);
    return true;
  });
  expect(await app.post(line)).toMatchObject({ status: 404, error: "no such bot" });
  expect(waitingSends()[app.threadId]).toBeUndefined();
});

it("keeps a line the engine took as its turn ended, and a Retry does not hand it over again", async () => {
  const app = chat(async (store, botId, _text, consumed) => {
    consumed(true); // the model read the line in the running turn
    store.setActivity(botId, "idle"); // ...and the turn ended before the acknowledgement was back
    return true;
  });

  const first = await app.post(line);
  // the app's Retry: the same words under the same sendId (src/components/Composer.tsx retryFailedSend)
  const retry = await app.post(line);

  expect({
    first: { status: first.status, error: first.error, steered: first.steered },
    retry: { status: retry.status, sameRow: retry.message?.id !== undefined && retry.message.id === first.message?.id },
    rowsInChat: app.rows(line.text).length,
    handedToAi: app.handed,
  }).toEqual({
    first: { status: 202, error: undefined, steered: true },
    retry: { status: 202, sameRow: true },
    rowsInChat: 1,
    handedToAi: ["running turn: use the blue logo"],
  });
});

it("gives a line its own turn when the engine dropped it as the turn ended", async () => {
  const app = chat(async (store, botId, _text, consumed) => {
    consumed(false); // the engine says the model will never read it
    store.setActivity(botId, "idle");
    return true;
  });

  const first = await app.post(line);
  const retry = await app.post(line);

  expect({
    first: { status: first.status, error: first.error },
    retry: { status: retry.status, sameRow: retry.message?.id !== undefined && retry.message.id === first.message?.id },
    rowsInChat: app.rows(line.text).length,
    ownTurns: app.handed.filter((entry) => entry.startsWith("own turn")),
  }).toEqual({
    first: { status: 202, error: undefined },
    retry: { status: 202, sameRow: true },
    rowsInChat: 1,
    ownTurns: ["own turn: use the blue logo"],
  });
});

it("gives a line its own turn when the engine drops it only after the turn ended", async () => {
  let late!: Consumed;
  const app = chat(async (store, botId, _text, consumed) => {
    late = consumed; // accepted, not read yet
    store.setActivity(botId, "idle");
    return true;
  });

  const first = await app.post(line);
  late(false); // e.g. the engine's process closed with the line still unread

  expect({
    first: { status: first.status, error: first.error },
    rowsInChat: app.rows(line.text).length,
    ownTurns: app.handed.filter((entry) => entry.startsWith("own turn")),
  }).toEqual({
    first: { status: 202, error: undefined },
    rowsInChat: 1,
    ownTurns: ["own turn: use the blue logo"],
  });
});

it("gives a late dropped line to the AI it was sent to, not to one picked since", async () => {
  let late!: Consumed;
  const app = chat(async (store, botId, _text, consumed) => {
    late = consumed;
    store.setActivity(botId, "idle");
    return true;
  });
  await app.post(line);
  app.store.patchBot(app.botId, { modelSelection: { instanceId: "codex", model: "gpt" } });
  late(false);
  expect(app.rows(line.text)).toEqual([expect.objectContaining({ turnModel: selection() })]);
});

it("keeps a line the engine took just before another task of the bot was opened", async () => {
  let open = true;
  const app = chat(async (store, botId, _text, consumed) => {
    consumed(true);
    if (open) store.createTask(botId, "Another task");
    return true;
  });

  const first = await app.post(line);
  app.store.setActivity(app.botId, "idle");
  expect(app.store.switchTask(app.botId, app.threadId)?.threadId).toBe(app.threadId);
  open = false;
  const retry = await app.post(line);

  expect({
    first: { status: first.status, error: first.error },
    retryStatus: retry.status,
    rowsInChat: app.rows(line.text).length,
    handedToAi: app.handed,
  }).toEqual({
    first: { status: 202, error: undefined },
    retryStatus: 202,
    rowsInChat: 1,
    handedToAi: ["running turn: use the blue logo"],
  });
});

/** A line taken into a working turn, and what its engine says of it later. */
async function takenLine(extra?: Parameters<typeof chat>[1]) {
  let late!: Consumed;
  const app = chat(async (_store, _botId, _text, consumed) => {
    late = consumed;
    return true;
  }, extra);
  await app.post(line);
  return { ...app, late: (read: boolean) => late(read), ownTurns: () => app.handed.filter((entry) => entry.startsWith("own turn")) };
}

it("gives a line its own turn after the next one when the engine drops it while that one runs", async () => {
  const app = await takenLine();
  app.late(false);
  expect(app.ownTurns()).toEqual([]);
  app.store.setActivity(app.botId, "idle");
  app.drain();
  app.drain();
  expect(app.ownTurns()).toEqual(["own turn: use the blue logo"]);
  expect(app.rows(line.text)).toHaveLength(1);
});

it("leaves a dropped line that waits in the chat alone on Stop, not in the box too", async () => {
  const app = await takenLine();
  app.late(false);
  expect(cancelQueuedSends(app.botId, app.threadId, app.store)).toEqual([]);
  expect(app.rows(line.text)).toEqual([expect.objectContaining({ id: expect.any(String) })]);
  expect(app.rows(line.text)[0]!.queued).toBeUndefined();
  expect(app.rows(line.text)[0]!.stopped).toBe(true);
  app.store.setActivity(app.botId, "idle");
  app.drain();
  expect(app.ownTurns()).toEqual([]);
});

const correction = { text: "actually red", sendId: "send-turn-end-0000000002" };

function restart(store: Store) {
  store.flushSaves();
  _resetSteerQueue();
  const next = new Store(selection);
  initializeSteerQueue(next);
  return next;
}

it("ignores a stale pending receipt for a typed line already read", async () => {
  const app = await takenLine();
  const file = join(DATA_DIR, "queued-sends.json");
  const pending = readFileSync(file);
  app.late(true);
  writeFileSync(file, pending);
  const next = restart(app.store);
  expect(next.messagesFor(app.threadId).filter(row => row.sendId === line.sendId)).toMatchObject([{ steered: true, steerRead: true }]);
  expect(waitingSends()[app.threadId]).toBeUndefined();
});

it("keeps a line without a send ID between the two orders when a worker note rides with it", async () => {
  const prompts: string[] = [];
  const drops: Consumed[] = [];
  const app = chat(async (_store, _id, text, consumed) => {
    prompts.push(text);
    drops.push(consumed);
    return true;
  }, {
    quitting: () => true,
    queuePressure: createQueuePressure({
      turn: () => ({ botId: app.botId, turnId: "turn", helperHint: true }), startedAt: () => 0,
      room: () => false, workerReady: () => true, livePanes: async () => 1,
      messages: id => app.store.activePath(id), waiting: () => [],
    }),
  });
  const middle = { text: "Add blue to the list" };
  for (const item of [line, middle, correction]) expect((await app.post(item)).steered).toBe(true);
  expect(prompts.map(text => text.includes(QUEUE_PRESSURE_WORKER_NOTE))).toEqual([false, true, false]);
  for (const drop of drops) drop(false);
  const next = restart(app.store);
  const run = vi.fn();
  for (const _ of prompts) drainSteeredMessages(next, run);
  expect(run.mock.calls.map(call => call[2])).toEqual([line.text, middle.text, correction.text]);
});

it.each(["before", "after", "never"] as const)("keeps one copy through two restarts (read relative to the write: %s)", async when => {
  let report!: Consumed;
  const app = chat(async (_store, _id, _text, consumed) => {
    report = consumed;
    if (when === "before") report(true);
    return true;
  });
  const { threadId } = app;
  const start = app.store.appendMessage(threadId, { role: "user", kind: "text", text: "start" });
  await app.post(line);
  if (when === "after") report(true);
  const next = restart(restart(app.store));
  const rows = next.activePath(threadId);
  const sent = rows.find(row => row.sendId === line.sendId)!;
  const prompt = unsettledRequest({ instructionId: start.id }, rows);
  const run = vi.fn();
  drainSteeredMessages(next, run);
  drainSteeredMessages(restart(next), run);
  expect([prompt, ...run.mock.calls.map(call => call[2])]).toEqual(when === "never" ? ["start", line.text] : ["start"]);
  expect(next.activePath(threadId).filter(row => row.sendId === line.sendId)).toHaveLength(1);
  if (when !== "never") {
    expect(withoutTaker(sent).steerRead).toBeUndefined();
    expect(syncedRow(withoutTaker(sent), sent).steerRead).toBe(true);
  }
});

it.each(["codex", "grokAgent"])("recognizes what %s can confirm as the app closes", async provider => {
  const app = chat(async (_store, _id, _text, consumed) => {
    consumed(true, provider === "grokAgent", true);
    return true;
  }, { quitting: () => true }, provider);
  expect((await app.post(line)).steered).toBe(true);
  const run = vi.fn();
  drainSteeredMessages(restart(app.store), run);
  expect(run.mock.calls.map(call => call[2])).toEqual(provider === "codex" ? [line.text] : []);
});

it("keeps a read that beats a failed chat write across a crash", async () => {
  const app = chat(async (_store, _id, _text, consumed) => { consumed(true); return true; });
  vi.spyOn(app.store, "appendMessage").mockImplementationOnce(() => { throw new Error("disk full"); });
  expect((await app.post(line)).status).toBe(500);
  const next = restart(app.store);
  expect(waitingSends()[app.threadId]).toBeUndefined();
  expect(next.activePath(app.threadId).filter(row => row.text === line.text)).toHaveLength(1);
});

it("keeps a late read when the row could not be updated", async () => {
  const app = await takenLine();
  vi.spyOn(app.store, "patchRow").mockImplementationOnce(() => { throw new Error("disk full"); });
  app.late(true);
  const next = restart(app.store);
  expect(waitingSends()[app.threadId]).toBeUndefined();
  expect(next.activePath(app.threadId).filter(row => row.text === line.text)).toMatchObject([{ steerRead: true }]);
});

it("keeps the earlier request when a later unread line is withdrawn", async () => {
  const app = chat(async () => true);
  const { threadId } = app;
  const start = app.store.appendMessage(threadId, { role: "user", kind: "text", text: "start" });
  await app.post(line);
  expect(cancelSteeredMessage(app.botId, line.sendId, app.store)).toEqual({ cancelled: true });
  const next = restart(app.store);
  expect(unsettledRequest({ instructionId: start.id }, next.activePath(threadId))).toBe("start");
});

it("keeps an unread line with the request it joined after Stop", async () => {
  const app = chat(async () => true);
  const { threadId } = app;
  const start = app.store.appendMessage(threadId, { role: "user", kind: "text", text: "start" });
  await app.post(line);
  expect(cancelQueuedSends(app.botId, threadId, app.store)).toEqual([]);
  const next = restart(app.store);
  expect(unsettledRequest({ instructionId: start.id }, next.activePath(threadId))).toBe(`start | ${line.text}`);
});

it.each(["cancel", "Stop", "edit"])("respects %s during recovery of a line still inside the engine", async action => {
  const app = await takenLine();
  const { botId, threadId } = app;
  let store = app.store;
  if (action === "cancel") expect(cancelSteeredMessage(botId, line.sendId, store)).toEqual({ cancelled: true });
  if (action === "Stop") expect(cancelQueuedSends(botId, threadId, store)).toEqual([]);
  if (action === "edit") {
    store = restart(store);
    const held = waitingSends()[threadId]?.[0];
    expect(held).toBeDefined();
    expect(rewordQueuedSend(store, botId, threadId, held!.queueId, correction.text, undefined, () => correction.text)).toBe(true);
  } else app.late(false);
  const next = restart(store);
  const run = vi.fn();
  drainSteeredMessages(next, run);
  expect(run.mock.calls.map(call => call[2])).toEqual(action === "edit" ? [correction.text] : []);
  const rows = next.activePath(threadId).filter(row => row.sendId === line.sendId);
  expect(rows).toMatchObject([action === "edit" ? { text: correction.text } : action === "cancel" ? { takenBack: true } : { stopped: true }]);
});

it("puts a dropped line back before a correction that waits for the next turn", async () => {
  const app = await takenLine();
  expect((await app.post({ ...correction, deliver: "after" })).queued).toBe(true);
  app.late(false);
  app.store.setActivity(app.botId, "idle");
  app.drain();
  app.drain();
  expect(app.ownTurns()).toEqual(["own turn: use the blue logo", "own turn: actually red"]);
});

it("puts a dropped line back before a correction the engine refused", async () => {
  let late!: Consumed;
  const app = chat(async (_store, _botId, text, consumed) => {
    if (text.endsWith(correction.text)) return false;
    late = consumed;
    return true;
  });
  await app.post(line);
  expect((await app.post(correction)).queued).toBe(true);
  late(false);
  app.store.setActivity(app.botId, "idle");
  app.drain();
  app.drain();
  expect(app.handed.filter((entry) => entry.startsWith("own turn"))).toEqual(["own turn: use the blue logo", "own turn: actually red"]);
});

it("puts two dropped lines back in the order they were typed, whichever comes back first", async () => {
  const late: Consumed[] = [];
  const app = chat(async (_store, _botId, _text, consumed) => {
    late.push(consumed);
    return true;
  });
  await app.post(line);
  await app.post(correction);
  late[1]!(false);
  late[0]!(false);
  app.store.setActivity(app.botId, "idle");
  app.drain();
  app.drain();
  expect(app.handed.filter((entry) => entry.startsWith("own turn"))).toEqual(["own turn: use the blue logo", "own turn: actually red"]);
});

it("keeps a dropped line that waits when it is sent now", async () => {
  const app = await takenLine();
  app.late(false);
  const [held] = waitingSends()[app.threadId]!;
  expect((await app.post({ ...line, queueId: held!.queueId })).queued).toBe(true);
  app.store.setActivity(app.botId, "idle");
  app.drain();
  expect(app.ownTurns()).toEqual(["own turn: use the blue logo"]);
  expect(app.rows(line.text)).toHaveLength(1);
});

it("leaves a dropped line alone after Stop, and with its cut-off turn when the app quits", async () => {
  const stopped = await takenLine();
  cancelQuickAsks(stopped.store, stopped.botId, [stopped.threadId]);
  const quit = await takenLine({ quitting: () => true });
  for (const app of [stopped, quit]) {
    app.late(false);
    app.store.setActivity(app.botId, "idle");
    app.drain();
    expect(app.ownTurns()).toEqual([]);
    expect(app.rows(line.text)).toMatchObject([{ steered: true }]);
  }
});
