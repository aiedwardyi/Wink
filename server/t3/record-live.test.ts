import { spawn } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeMessageDb, scanThreadRows, searchMessages } from "../message-db.ts";
import { redactSecretsInText } from "../redact.ts";
import { Store, type Message } from "../store.ts";
import { asksNudge } from "../task-asks.ts";
import { bootPaneWakes, paneNoteWaiting, paneWakeChats, PANE_WAKE_PROMPT, PaneWakeScheduler } from "../pane-wake.ts";
import { drainWaitingOn, queueDelegation } from "../delegations.ts";
import { removeTestData } from "../testing/test-home.ts";
import type { createApp as productionApp } from "./app.mjs";
import { chatLifecycle } from "./lifecycle.ts";
import { mergeHistory } from "./record.ts";

type NativeSend = { threadId: string; messageId: string; text: string };
type NativeEvent = NativeSend & { type: string; runId: string };
type EventSink = { onEvent(event: NativeEvent): void };
type Frame = { event?: { delta?: string } };

// Load the actual browser-side chat and its catalog without adding the lab browser project to the server build.
const { createApp } = await vi.importActual<{
  createApp(options: Parameters<typeof productionApp>[0], adapters: typeof services): ReturnType<typeof productionApp>;
}>("./app.mjs");
const { catalog } = await vi.importActual<{ catalog(profiles: object[]): object[] }>("../../lab/t3/live/models.mjs");

const prompts: string[] = [];
const frames: Frame[] = [];
let finish: () => void;
const secret = "sk-" + "x".repeat(44);
let application: ReturnType<typeof productionApp> | undefined;

async function openT3({ live, onEvent }: EventSink & { live: { prepare(input: NativeSend): Promise<void>; onProject(id: string): void } }) {
  live.onProject("fixture");
  return {
    async resume() {}, async close() {}, scope() {},
    async send(input: NativeSend) {
      await live.prepare(input);
      const runId = input.messageId;
      finish = () => onEvent({ ...input, type: "error", text: "failed " + secret, runId });
      if (input.text !== "working") finish();
      return { delivery: "started", runId };
    },
  };
}

const services = {
  openTools: async () => ({ bind() {}, close() {} }),
  startHost: async () => {
    const instances = catalog([{ enabled: true, installed: true, driver: "codex", instanceId: "codex",
      status: "ready", auth: { status: "authenticated" }, models: [{ slug: "test", name: "Test", isCustom: false, capabilities: null }] }]);
    return { instances, providers: instances, openT3, async prepare(instructions: string, text: string) {
      prompts.push(instructions + text);
      return { text };
    }, close() {} };
  },
};

afterEach(async () => {
  await application?.close();
  application = undefined;
  closeMessageDb();
  removeTestData(DATA_DIR);
  prompts.length = 0;
  frames.length = 0;
});

function fixture(folder = () => DATA_DIR, recall?: string, settled = () => {}, adapters = services,
  paneNote?: Parameters<typeof productionApp>[0]["paneNote"]) {
  const store = new Store(() => ({ instanceId: "codex", model: "test" }));
  const bot = store.createBot({ name: "Example" }, { seedMessages: false });
  const pull = vi.fn(async () => {});
  const settle = vi.fn(async () => {});
  // SAFETY: Only prepare is used here for typed messages and worker notes.
  const { prepare } = chatLifecycle({ store, limitWaits: { held: () => false } } as unknown as Parameters<typeof chatLifecycle>[0]);
  const notes = recall ? chatLifecycle({
    store, keepGoing: { rules: () => "" }, notes: {
      owner: () => "Owner", sync: () => [], window: () => 128_000,
      memoryLookup: { ready() {}, take: () => [recall] },
      accountNotices: { forTurn: () => ({ text: "", commit() {} }) },
    },
  } as unknown as Parameters<typeof chatLifecycle>[0]).tasks.notes : undefined;
  const app = application = createApp({
    root: DATA_DIR, record: { store, pull, settle },
    restoreAccounts: async () => {}, context: () => "", pin() {}, lookup: () => ({ ...bot, cwd: folder() }),
    started() {}, settled, tool() {}, request() {}, prepare, paneNote,
    tasks: { notes, checkResume: vi.fn(), input: () => asksNudge([{ id: "A1", ask: "Private marigold", status: "building", at: 1, changedAt: 1 }], 2, "hello", [], true), landed() {} },
    claudeAccounts: vi.fn(), codexAccounts: vi.fn(), reach: vi.fn(), pick: vi.fn(),
    answerCard: vi.fn(), respondCard: vi.fn(),
    integrations: vi.fn(), sent() {}, screenSent() {}, screenJoined() {}, hosted: () => false, clientMessage: m => m,
    publish: frame => frames.push(structuredClone(frame)),
  }, adapters);
  return { store, bot, app, pull, settle };
}

async function museHeardReport(pickup: { attach(host: ReturnType<typeof spawn>): void }, text: string) {
  const host = spawn(process.execPath, ["--require", join(import.meta.dirname, "provider.cjs"), "-e", `
    const muse = require("node:child_process").spawn(process.execPath,
      ["-e", "process.stdin.on('data', data => console.log(JSON.stringify({ heard: data.includes('Worker finished') })))",
        "--", "muse.cmd", "serve", "--trust-workspace"],
      { windowsHide: true, env: { ...process.env, T3CODE_THREAD_ID: "native" } });
    muse.stdout.pipe(process.stdout);
    muse.stdin.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "turn/steer",
      params: { sessionId: "session", expectedTurnId: "live", input: [{ type: "text", text: process.argv[1] }] } }) + "\\n");
  `, text], { windowsHide: true });
  pickup.attach(host);
  try {
    for await (const line of createInterface({ input: host.stdout })) {
      if (!line.startsWith("{")) continue;
      const { heard, result } = JSON.parse(line);
      if (result?.turnId === "live") return false;
      return heard;
    }
    throw new Error("Missing Muse receipt");
  } finally { host.stdin.end(); }
}

it.each(["person", "wake", "peer", "unconfirmed", "refused", "withdrawn", "earlier note", "hand-off", "Grok",
  "reconnect", "withdrawn reconnect", "Muse", "withdrawn Muse", "unread Muse"])("delivers a live report once across restart during a %s turn", async mode => {
  const { threadProjection } = await vi.importActual<any>("../../lab/t3/runtime/projection.mjs");
  const { createPickup } = await vi.importActual<any>("./pickup.mjs");
  let projection = threadProjection("native");
  let reconnect!: (item: object) => void;
  const commands: any[] = [];
  const pickup = createPickup(DATA_DIR, { lookup: () => ({ ...bot, cwd: DATA_DIR }), context: () => "" });
  const within = { threadId: "native", runId: "live", nodeId: "root" };
  let sequence = 0;
  const update = (type: string, payload: object) => projection.update([{ kind: "event", sequence: ++sequence,
    event: { ...within, type, payload } }]);
  const host = {
    ...await services.startHost(), prepareTurn: pickup.prepareTurn, ended: pickup.ended,
    control(use: (socket: object) => Promise<number>) {
      const socket = { onopen() {}, onmessage(_event: object) {}, close() {}, send(data: string) {
        const { payload, id } = JSON.parse(data);
        commands.push(payload);
        const exit = mode === "refused" ? { _tag: "Failure" } : { _tag: "Success", value: { sequence } };
        socket.onmessage({ data: JSON.stringify({ _tag: "Exit", requestId: id, exit }) });
      } };
      queueMicrotask(() => socket.onopen());
      return use(socket);
    },
    openT3: async ({ live, onEvent }: any) => ({
      async resume() {}, async close() {}, scope() {},
      async send(input: NativeSend) {
        const message = await live.prepare(input);
        prompts.push(pickup.resolve(message.text.slice(6, 42)) + message.text.slice(44));
        live.onThread({ threadId: input.threadId, t3ThreadId: "native" }, projection);
        const run = { id: "live", threadId: "native", userMessageId: input.messageId, rootNodeId: "root",
          activeAttemptId: "attempt", modelSelection: bot.modelSelection, status: "running" };
        update("run.created", run);
        update("run-attempt.created", { id: "attempt", runId: run.id, rootNodeId: "root", attemptOrdinal: 1, status: "running" });
        reconnect = item => {
          const { attempt } = projection.read(run.id);
          projection = threadProjection("native");
          projection.update([{ kind: "snapshot", snapshotSequence: ++sequence, projection: {
            thread: { id: "native" }, runs: [run], attempts: [attempt], nodes: [], providerTurns: [], turnItems: [item],
          } }]);
          live.onThread({ threadId: input.threadId, t3ThreadId: "native" }, projection);
        };
        finish = () => {
          update("run.updated", { ...run, status: "interrupted" });
          onEvent({ ...input, type: "interrupted", runId: run.id });
        };
        return { delivery: "started", runId: run.id };
      },
    }),
  };
  if (mode === "Grok") host.providers = [{ instanceId: "codex", driverKind: "acpRegistry" }];
  const muse = mode.endsWith("Muse");
  if (muse) host.providers = [{ instanceId: "codex", driverKind: "muse" }];
  const { app, store, bot } = fixture(undefined, undefined, () => scheduler.settled(id),
    { ...services, startHost: async () => host }, (...args) => scheduler.noteArrived(...args));
  const { id, threadId } = bot;
  const wake = { paneNoteWake: true, cardContinuation: true };
  const starts: Promise<unknown>[] = [];
  const scheduler = new PaneWakeScheduler({
    enabled: () => true, busy: () => !!app.writer(id), hasNotes: () => paneNoteWaiting(store, id, threadId),
    wake() {
      const start = app.start(id, PANE_WAKE_PROMPT, wake);
      starts.push(start);
      return start;
    },
  });
  const restart = () => {
    const saved = new Store(() => bot.modelSelection);
    return bootPaneWakes(paneWakeChats(saved), key => saved.activePathBack(key), "home");
  };
  try {
    await app.start(id, "working", mode === "peer" ? { commsDepth: 1 } : mode === "wake" ? wake : {});
    const earlier = mode === "earlier note" || mode === "hand-off";
    if (earlier) store.appendMessage(threadId, { role: "bot", kind: "note", text: "Helper waits", origin: "home" });
    if (mode === "hand-off") store.appendMessage(threadId, { role: "bot", kind: "activity", text: "Please check",
      comm: { groupId: "pair", withBotId: "sam", withName: "Sam", withColor: "", peer: "message" } });
    const note = store.appendMessage(threadId, { role: "bot", kind: "note", text: "Worker finished", workerSessionId: "worker01", origin: "home" });
    await app.launch(threadId, note);
    const waits = mode === "peer" || mode === "Grok";
    expect(commands).toHaveLength(waits ? 0 : 1);
    expect(restart()).toEqual([{ botId: id, threadId }]);
    const confirmed = mode === "person" || mode === "wake" || mode === "reconnect" || mode === "Muse";
    if (!waits && mode !== "refused") {
      const command = commands[0];
      expect(command).toMatchObject({ type: "message.dispatch", threadId: "native", modelSelection: bot.modelSelection,
        dispatchMode: { type: "steer_active", targetRunId: "live" } });
      expect(command.text).toMatch(/^\[wink:[a-f0-9-]{36}\]\n$/);
      const owner = store.bot(id)!;
      const item = { ...within, type: "user_message", inputIntent: "steer",
        id: "steer", text: command.text, messageId: command.messageId, status: "completed" };
      update("turn-item.updated", item);
      if (!muse) update("turn-item.updated", { ...item, status: "pending" });
      expect(paneNoteWaiting(store, id, threadId)).toBe(true);
      const withdrawn = mode.startsWith("withdrawn");
      owner.paneWakePaused = withdrawn;
      if (mode !== "unread Muse") {
        const heard = muse ? await museHeardReport(pickup, command.text) :
          String(pickup.resolve(command.text.slice(6, 42))).includes("Worker finished");
        expect(heard).toBe(!withdrawn);
      }
      owner.paneWakePaused = false;
      if (!muse || withdrawn) expect(paneNoteWaiting(store, id, threadId)).toBe(true);
      if (mode.endsWith("reconnect")) reconnect(item);
      else if (!muse && (confirmed || earlier || withdrawn)) update("turn-item.updated", item);
      if (confirmed) expect(restart()).toEqual([]);
    }
    finish();
    expect(restart()).toEqual(confirmed ? [] : [{ botId: id, threadId }]);
    expect(starts).toHaveLength(confirmed ? 0 : 1);
    if (!confirmed) {
      await starts[0];
      expect(prompts.at(-1)?.split("Worker finished")).toHaveLength(earlier ? 1 : 2);
      expect(prompts.at(-1)?.split("Helper waits")).toHaveLength(earlier ? 2 : 1);
      finish();
      expect(starts).toHaveLength(1);
    }
    expect(restart()).toEqual([]);
    expect(store.activePath(threadId).filter(row => row.role === "user").map(row => row.text)).toEqual(mode === "wake" ? [] : ["working"]);
  } finally { pickup.close(); }
});

it("starts a waiting report before the next queued bot message", async () => {
  const starts: Promise<unknown>[] = [];
  let sent!: (start: Promise<unknown>) => void;
  const peer = new Promise<unknown>(resolve => { sent = resolve; });
  const { app, bot, store } = fixture(undefined, undefined, () => drain());
  const { id, threadId } = bot;
  const from = store.createBot({ name: "Sender" });
  const busy = () => !!app.writer(id);
  const scheduler = new PaneWakeScheduler({
    enabled: () => true, busy, hasNotes: () => paneNoteWaiting(store, id, threadId),
    wake() {
      const start = app.start(id, PANE_WAKE_PROMPT, { paneNoteWake: true, cardContinuation: true });
      starts.push(start);
      return start;
    },
  });
  const bus = { store, broadcast() {}, senderBusy: busy,
    beforePeer: () => scheduler.beforePeer(id, threadId, drain) };
  function drain() {
    drainWaitingOn(bus, bus, (target, text, commsDepth) => {
      const start = app.start(target, text, { commsDepth });
      starts.push(start);
      sent(start);
    });
  }
  await app.start(id, "working", { commsDepth: 1 });
  const row = store.appendMessage(threadId, { role: "bot", kind: "note", text: "Worker finished", workerSessionId: "worker01" });
  app.launch(threadId, row);
  scheduler.noteArrived(id, threadId);
  queueDelegation(bus, from, { toBotId: id, depth: 0, message: "Next question" }, 1, from.threadId, { ready: true });
  drain();
  expect(starts).toHaveLength(0);
  finish();
  await starts[0];
  expect(prompts[1]).toContain("Worker finished");
  expect(prompts[1]).toContain(PANE_WAKE_PROMPT);
  await peer;
  expect(prompts[2]).toContain("Next question");
  expect(prompts).toHaveLength(3);
});

it("keeps the sprint and recalled facts in the provider input and out of search, the page and sync", async () => {
  const { app, bot } = fixture(undefined, "Recalled persimmon");
  await app.start(bot.id, "hello");
  expect(prompts[0]).toContain("Private marigold");
  expect(prompts[0]).toContain("Recalled persimmon");
  expect(searchMessages("hello", 2, bot.threadId)).toHaveLength(1);
  expect(searchMessages("marigold", 2, bot.threadId)).toEqual([]);
  expect(searchMessages("persimmon", 2, bot.threadId)).toEqual([]);
  expect(JSON.stringify(scanThreadRows(bot.threadId).messages)).not.toMatch(/marigold|persimmon/);
  expect(JSON.stringify([frames, await app.page(bot.threadId)])).not.toMatch(/marigold|persimmon/);
});

it.each(["idle", "working", "follow-up"])("keeps the first helper report pending across a failed wake and restart while %s", async state => {
  const { app, store, bot } = fixture();
  const { id, threadId } = bot;
  await app.start(id, state === "working" ? "working" : "check");
  const note = store.appendMessage(threadId, { role: "bot", kind: "note", text: "[pane worker01] DONE: verified",
    workerSessionId: "worker01", origin: "home" });
  app.launch(threadId, note);
  if (state === "working") {
    finish();
    expect(store.activePath(threadId).at(-1)?.kind).toBe("activity");
    expect((await app.page(threadId))?.messages.at(-1)?.parentId).toBe(note.id);
  }
  if (state === "follow-up") await app.start(id, "continue");
  const reopened = new Store(() => bot.modelSelection);
  const wakes = (saved: Store) => bootPaneWakes(paneWakeChats(saved), key => saved.activePathBack(key), "home");
  expect(reopened.activePath(threadId).map(row => row.id)).toContain(note.id);
  expect(paneNoteWaiting(reopened, id, threadId)).toBe(true);
  expect(wakes(reopened)).toContainEqual({ botId: id, threadId });
  await app.start(id, PANE_WAKE_PROMPT, { paneNoteWake: true, cardContinuation: true });
  expect(prompts.at(-1)).toContain("DONE: verified");
  expect(wakes(new Store(() => bot.modelSelection))).toContainEqual({ botId: id, threadId });
});

it("1 reuses a prewritten user row and sends once when its send id differs from its stable id", async () => {
  const { app, store, bot } = fixture();
  const userMessage = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "queued", sendId: "receipt", pasted: [[1, 5]], image: "chart.png" });
  await app.start(bot.id, "queued", { userMessage, sendId: "receipt" });
  expect(prompts).toHaveLength(1);
  const rows = store.activePath(bot.threadId);
  expect(rows).toHaveLength(2);
  expect(rows[0]).toEqual(userMessage);
  expect(rows[1].parentId).toBe(userMessage.id);
  const page = (await app.page(bot.threadId))!;
  expect(page.messages.map(row => row.id)).toEqual(rows.map(row => row.id));
  expect(page.messages[0]).toMatchObject(userMessage);
});

it("carries the original plan and decision past the recent rows on import and a folder switch", async () => {
  let cwd = DATA_DIR;
  const { app, store, bot } = fixture(() => cwd);
  const plan = "Implementation plan: index the archive, then verify every link.";
  const decision = "Agreed. Keep the index offline and show me the broken links.";
  store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: plan });
  store.appendMessage(bot.threadId, { role: "user", kind: "text", text: decision });
  for (let i = 0; i < 50; i++) {
    store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "checking ".repeat(100) });
  }
  await app.start(bot.id, "continue");
  cwd += "/other";
  await app.start(bot.id, "carry on");
  expect(prompts).toHaveLength(2);
  for (const prompt of prompts) {
    expect(prompt).toContain(plan);
    expect(prompt).toContain(decision);
  }
});

it("restores a queued turn's plan from the selected path after restart", async () => {
  const { store, bot } = fixture();
  const { createPickup } = await vi.importActual<{
    createPickup(root: string, options: object): {
      prepareTurn(bot: object, text: string): { text: string };
      resolve(id: string): string;
      close(): void;
    };
  }>("./pickup.mjs");
  const current = { ...bot, cwd: DATA_DIR };
  const options = { record: { store }, lookup: () => current, context: () => "" };
  const proposal = "First build the local index, then check the links.";
  const answer = "Yes, do that and keep the index offline.";
  store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: proposal });
  store.appendMessage(bot.threadId, { role: "user", kind: "text", text: answer });
  store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "Hidden plan detail", summarized: true });
  const before = createPickup(DATA_DIR, options);
  const id = before.prepareTurn(current, "continue").text.slice(6, 42);
  before.close();
  const after = createPickup(DATA_DIR, options);
  try {
    const prompt = after.resolve(id);
    expect(prompt).toContain(proposal);
    expect(prompt).toContain(answer);
    expect(prompt).not.toContain("Hidden plan detail");
  } finally { after.close(); }
});

it("hands a peer message to a changed project exactly once", async () => {
  let cwd = DATA_DIR;
  const { app, store, bot } = fixture(() => cwd);
  await app.start(bot.id, "first");
  store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "bring the apricot notes" });
  cwd += "/other";
  await app.start(bot.id, "continue");
  await app.start(bot.id, "next");
  expect(prompts[1].match(/bring the apricot notes/g)).toHaveLength(1);
  expect(prompts[2]).not.toContain("bring the apricot notes");
});

it("an open chat can react to a synced reply before another send", async () => {
  const { app, store, bot } = fixture();
  const { threadId } = bot;
  await app.start(bot.id, "first");
  const peer = { role: "bot", kind: "text", id: "peer", text: "another PC", parentId: store.activeLeaf(threadId), at: Date.now() };
  store.applySyncChanges(bot.id, threadId, [
    { kind: "row", value: peer, rowId: peer.id, cursor: 1, conflict: false },
    { kind: "head", value: peer.id, rowId: "", cursor: 2, conflict: false },
  ]);
  expect(await app.react(threadId, peer.id, "👍", "owner")).toMatchObject(peer);
  expect((await app.page(threadId))!.messages.filter(m => m.id === peer.id)).toHaveLength(1);
  expect(prompts).toHaveLength(1);
});

it("4 pulls and waits for conflicting peer heads before dispatch to an already open chat", async () => {
  const { app, store, bot, pull, settle } = fixture();
  await app.start(bot.id, "first");
  const threadId = bot.threadId;
  const last = store.activeLeaf(threadId);
  const peer = { role: "user", kind: "text", id: "remote", text: "choose apricot", parentId: last, at: Date.now() };
  settle.mockImplementationOnce(async () => {
    expect(prompts).toHaveLength(1);
    store.applySyncChanges(bot.id, threadId, [
      { kind: "row", value: peer, rowId: peer.id, cursor: 1, conflict: false },
      { kind: "head", value: peer.id, rowId: "", cursor: 2, conflict: false },
    ]);
  });
  await app.start(bot.id, "which fruit?");
  expect(pull).toHaveBeenCalledWith(threadId);
  expect(settle).toHaveBeenCalledWith(threadId);
  expect(prompts).toHaveLength(2);
  expect(prompts[1]).toContain("choose apricot");
  const messages = (await app.page(threadId))!.messages;
  expect(messages.filter(m => m.id === peer.id)).toHaveLength(1);
  expect(messages.find(m => m.text === "which fruit?")?.parentId).toBe("remote");
  expect(store.activePath(threadId).map(m => m.id)).toEqual(messages.map(m => m.id));
});

it("keeps a live answer appended during a large history merge", async () => {
  let messages = Array.from({ length: 130 }, (_, i) => ({
    id: String(i), at: i, role: "bot" as const, kind: "text" as const, text: "saved",
  }));
  const reply = { ...messages[0], id: "new", text: "Just arrived" };
  const merging = mergeHistory({
    snapshot: () => ({ bots: [{ messages }] }),
    replaceHistory: rows => { messages = rows as typeof messages; },
  }, messages.slice(), "thread", vi.fn());
  messages.push(reply);
  await merging;
  expect(messages.at(-1)).toEqual(reply);
});

it("indexes the held path once for 350 peer asks and follows a changed branch without whole-chat reads", async () => {
  const { createChat } = await vi.importActual<any>("./chat.mjs");
  const { presentHistory, presentPacket } = await vi.importActual<any>("./screen-talk.mjs");
  const { store, bot } = fixture();
  const { threadId } = bot;
  const host = { ...await services.startHost(), openT3: async (options: Parameters<typeof openT3>[0]) =>
    ({ ...await openT3(options), resume: async () => ({ t3ThreadId: "native", threadId }) }) };
  const chat = await createChat({ root: DATA_DIR, bot, host, record: { store },
    lookup: () => ({ ...bot, cwd: DATA_DIR }), context: () => "", pin() {}, emit() {}, bind() {}, imported() {} });
  try {
    const screen = await chat.screen();
    const whole = vi.spyOn(store, "messagesFor");
    const reads = vi.spyOn(store, "activePath");
    let scans = 0;
    const comm = { withBotId: "peer", withName: "Peer", withColor: "", groupId: "room" };
    const rows = Array.from({ length: 7_000 }, (_, i): Message => ({
      id: "row-" + i, role: "bot", kind: "activity", text: "ask " + i, at: i,
      ...(i < 350 && { comm: { ...comm, peer: "message" as const } }),
    }));
    Object.defineProperty(rows[6999], "comm", { get() { scans++; } });
    let path = Object.freeze(rows);
    const release = store.holdPath(threadId, () => path as Message[]);
    const asks = () => Array.from({ length: 350 }, (_, i) => ({
      type: "dynamic_tool", toolName: "mcp__agents__ask_bot", id: "ask-" + i,
      input: { bot_id: "peer", message: "ask " + i }, startedAt: new Date(i).toISOString(),
    }));
    try {
      presentHistory({ items: asks() }, screen);
      expect(whole).not.toHaveBeenCalled();
      expect(reads).toHaveBeenCalledTimes(1);
      expect(screen.links.get("ask-349").id).toBe("row-349");
      presentPacket({ values: asks().map(item => ({ item })) }, screen);
      expect(scans).toBe(1);
      path = Object.freeze(rows.with(349, { ...rows[349], id: "another-branch" }));
      presentHistory({ items: asks() }, screen);
      expect(screen.links.get("ask-349").id).toBe("another-branch");
      expect(scans).toBe(2);
      expect(reads).toHaveBeenCalledTimes(3);
      expect(whole).not.toHaveBeenCalled();
    } finally { release(); }
  } finally { await chat.close(); }
});

it("adds a new receipt to the open conversation and settles it in place on a second page", async () => {
  const { createChat } = await vi.importActual<any>("./chat.mjs");
  const { store, bot } = fixture();
  const { threadId } = bot;
  const host = { ...await services.startHost(), openT3: async (options: Parameters<typeof openT3>[0]) =>
    ({ ...await openT3(options), resume: async () => ({ t3ThreadId: "native", threadId }) }) };
  const chat = await createChat({ root: DATA_DIR, bot, host, record: { store },
    lookup: () => ({ ...bot, cwd: DATA_DIR }), context: () => "", pin() {}, emit() {}, bind() {}, imported() {} });
  try {
    const screen = await chat.screen();
    const refresh = vi.fn(), link = vi.fn();
    screen.channels = new Map([["page", { refresh, link }]]);
    const show = () => {
      const projection = { messages: [] as Message[] };
      screen.saved.prepend({ kind: "snapshot", projection });
      return projection.messages.map(row => row.id);
    };
    const alarm = { id: "alarm", at: 10, role: "bot", kind: "routine.run",
      routineRun: { runId: "run", routineId: "daily", routineName: "Daily", status: "running" } };
    chat.card(alarm);
    expect(refresh).toHaveBeenCalledOnce();
    expect(show()).toEqual(["saved-alarm"]);
    const changed = { ...alarm, routineRun: { ...alarm.routineRun, status: "completed" } };
    chat.card(changed);
    // A change to an existing card must leave the reader and older cursors in place.
    expect(refresh).toHaveBeenCalledOnce();
    expect(link.mock.lastCall?.[0]).toMatchObject([["saved-alarm", { card: changed }]]);
    expect(show()).toEqual(["saved-alarm"]);
    expect(link.mock.lastCall?.[0]).toMatchObject([["saved-alarm", { card: changed }]]);
    const request = { id: "choice", at: 11, role: "bot", kind: "options",
      card: { askUser: true, title: "Choose", subtitle: "Which size?", options: ["Small"] } };
    chat.card(request);
    expect(show()).toEqual(["saved-alarm"]);
    chat.card({ ...request, card: { ...request.card, answered: "Small" } });
    expect(show()).toEqual(["saved-alarm", "saved-choice"]);
    expect(store.activePath(threadId).map(row => row.id)).toEqual(["alarm", "choice"]);
  } finally { await chat.close(); }
});

it("keeps a page connected while its native reply is running", async () => {
  const { createChat } = await vi.importActual<any>("./chat.mjs");
  const { threadProjection } = await vi.importActual<any>("../../lab/t3/runtime/projection.mjs");
  const { store, bot } = fixture();
  const { threadId } = bot;
  const projection = threadProjection("native");
  const scope = { threadId, t3ThreadId: "native" };
  const host = { ...await services.startHost(), openT3: async ({ live }: any) => ({
    resume() { live.onThread(scope, projection); return scope; }, close() {},
  }) };
  const chat = await createChat({ root: DATA_DIR, bot, host, record: { store },
    lookup: () => ({ ...bot, cwd: DATA_DIR }), context: () => "", pin() {}, emit() {}, bind() {}, imported() {} });
  try {
    const screen = await chat.screen();
    const refresh = vi.fn();
    screen.channels = new Map([["page", { refresh }]]);
    await screen.prepare({ type: "message.dispatch", messageId: "typed", text: "question" });
    const run = { id: "r", userMessageId: "typed", threadId: "native", rootNodeId: "n", modelSelection: bot.modelSelection, status: "running" };
    projection.update([{ kind: "snapshot", snapshotSequence: 1, projection: { thread: { id: "native" }, runs: [run],
      attempts: [], providerTurns: [], nodes: [], turnItems: [{ type: "user_message", nodeId: "n", threadId: "native",
        runId: "r", messageId: "typed", id: "u", text: "question" }] } }]);
    store.appendMessage(threadId, { role: "bot", kind: "text", text: "remote" });
    await chat.refreshHistory();
    expect(refresh).not.toHaveBeenCalled();
    projection.update([{ kind: "event", sequence: 2, event: { threadId: "native", type: "run.updated", payload: { ...run, status: "completed" } } }]);
    await chat.refreshHistory();
    expect(refresh).toHaveBeenCalledOnce();
    expect(chat.snapshot().bots[0].messages.at(-1).text).toBe("remote");
  } finally { await chat.close(); }
});

it("shares a background read with Find and a page send without replaying old messages", async () => {
  const { createChat } = await vi.importActual<any>("./chat.mjs");
  const { store, bot } = fixture();
  const { threadId } = bot;
  for (let i = 0; i < 300; i++) store.appendMessage(threadId, { role: "bot", kind: "text", text: "saved " + i });
  const host = { ...await services.startHost(), openT3: async (options: Parameters<typeof openT3>[0]) =>
    ({ ...await openT3(options), resume: async () => ({ t3ThreadId: "native", threadId }) }) };
  const imported = vi.fn();
  const clientMessage = vi.fn((message: Message) => message);
  const chat = await createChat({ root: DATA_DIR, bot, host, record: { store, clientMessage }, screenOnly: true,
    lookup: () => ({ ...bot, cwd: DATA_DIR }), context: () => "", pin() {}, emit() {}, bind() {}, imported });
  try {
    const screen = await chat.screen();
    expect(chat.snapshot().bots[0].messages.length).toBeLessThan(300);
    const frame = { kind: "snapshot", projection: { messages: [] }, historyCursor: "" };
    screen.saved.prepend(frame);
    expect(frame.projection.messages).toHaveLength(64);
    const background = chat.expand();
    const finding = screen.saved.find({ query: "saved 0", index: 0 });
    const sending = screen.prepare({ type: "message.dispatch", messageId: "typed", text: "next" });
    const [, match] = await Promise.all([background, finding, sending, chat.expand()]);
    const result = { totalMatches: 0 };
    match(result);
    expect(result.totalMatches).toBe(1);
    expect(clientMessage).toHaveBeenCalledTimes(300);
    expect(chat.snapshot().bots[0].messages).toEqual(store.activePath(threadId));
    expect(imported).not.toHaveBeenCalled();
    const page = await screen.saved.page(new URLSearchParams({ cursor: frame.historyCursor }));
    expect(page.messages[0].text).toBe("saved 116");
  } finally { await chat.close(); }
});

it("4 a message typed in the page first gets what another PC added", async () => {
  const { createChat } = await vi.importActual<any>("./chat.mjs");
  const { store, bot, pull, settle } = fixture();
  const { threadId } = bot;
  const first = store.appendMessage(threadId, { role: "user", kind: "text", text: "first" });
  const host = { ...await services.startHost(), openT3: async (options: Parameters<typeof openT3>[0]) =>
    ({ ...await openT3(options), resume: async () => ({ t3ThreadId: "native", threadId }) }) };
  const chat = await createChat({ root: DATA_DIR, bot, host, record: { store, pull, settle },
    lookup: () => ({ ...bot, cwd: DATA_DIR }), context: () => "", pin() {}, emit() {}, bind() {}, imported() {} });
  try {
    const screen = await chat.screen();
    const refresh = vi.fn();
    screen.channels = new Map([["page", { refresh }]]);
    const peer = { role: "user", kind: "text", id: "remote", text: "choose apricot", parentId: first.id, at: Date.now() };
    settle.mockImplementationOnce(async () => {
      expect(prompts).toHaveLength(0);
      store.applySyncChanges(bot.id, threadId, [
        { kind: "row", value: peer, rowId: peer.id, cursor: 1, conflict: false },
        { kind: "head", value: peer.id, rowId: "", cursor: 2, conflict: false },
      ]);
    });
    await screen.prepare({ type: "message.dispatch", messageId: "typed", text: "which fruit?" });
    expect(pull).toHaveBeenLastCalledWith(threadId);
    expect(prompts.at(-1)).toContain("choose apricot");
    expect(refresh).toHaveBeenCalledOnce();
  } finally { await chat.close(); }
});

it("4 brings a peer edit of a known id into the next turn without duplicating it", async () => {
  const { app, store, bot } = fixture();
  await app.start(bot.id, "first");
  const threadId = bot.threadId;
  const last = store.activePath(threadId).at(-1)!;
  const edit = { ...last, kind: "text", text: "pick a pear", tool: undefined };
  store.applySyncChanges(bot.id, threadId, [
    { kind: "row", value: edit, rowId: last.id, cursor: 1, conflict: false },
  ]);
  await app.start(bot.id, "which fruit?");
  expect(prompts[1]).toContain("pick a pear");
  expect((await app.page(threadId))!.messages.filter(row => row.id === last.id)).toEqual([edit]);
});

it("6 masks native errors before the two feeds, snapshot and original store", async () => {
  const { app, bot, store } = fixture();
  await app.start(bot.id, "first");
  expect(JSON.stringify(frames)).not.toContain(secret);
  const messages = (await app.page(bot.threadId))!.messages;
  expect(messages.at(-1)?.tool?.name).toBe("error: failed " + redactSecretsInText(secret));
  expect(store.activePath(bot.threadId)).toEqual(messages);
});

it("6 split native output is safe in the live stream, replay, stopped row and final answer", async () => {
  const { openChat } = await vi.importActual<any>("../../lab/t3/chat/chat.ts");
  let event!: EventSink["onEvent"];
  const chat = await openChat(async ({ onEvent }: EventSink) => {
    event = onEvent;
    return { async send({ messageId }: NativeSend) { return { runId: messageId, delivery: "started" }; }, async close() {} };
  }, "", (frame: Frame) => frames.push(structuredClone(frame)), { protectOutput: true, identity: { threadId: "t", botId: "b" } });
  try {
    for (const type of ["done", "interrupted"]) {
      const ids = { threadId: "t", messageId: type, runId: type };
      await chat.send({ threadId: "t", sendId: type, text: "hello" }, "page");
      const text = "result " + secret;
      event({ ...ids, type: "delta", text: text.slice(0, 17) });
      event({ ...ids, type: "delta", text: text.slice(17) });
      const replay: Frame[] = [];
      chat.replay((frame: Frame) => replay.push(frame), "page");
      expect.soft(JSON.stringify(replay)).not.toContain(secret);
      event({ ...ids, type, text });
      expect.soft(chat.snapshot().bots[0].messages.at(-1).text).toBe(redactSecretsInText(text));
    }
    const stream = frames.map(f => f.event?.delta ?? "").join("");
    expect(stream).not.toContain(secret);
    expect(stream).toContain(redactSecretsInText(secret));
  } finally { await chat.close(); }
});

it("reacts to the current row while an open chat still holds the older text", async () => {
  const { createChat } = await vi.importActual<any>("./chat.mjs");
  const { store, bot } = fixture();
  const { threadId } = bot;
  const row = store.appendMessage(threadId, { role: "bot", kind: "text", text: "first" });
  const chat = await createChat({ root: DATA_DIR, bot, host: await services.startHost(), record: { store },
    lookup: () => ({ ...bot, cwd: DATA_DIR }), context: () => "", pin() {}, emit() {}, bind() {}, imported() {} });
  try {
    const edit = { ...row, text: "updated on PC two" };
    store.applySyncChanges(bot.id, threadId, [
      { kind: "row", value: edit, rowId: row.id, cursor: 1, conflict: false },
    ]);
    expect(store.row(threadId, row.id)?.text).toBe(edit.text);
    expect(chat.snapshot().bots[0].messages[0].text).toBe("first");
    const reacted = chat.react(row.id, "👍", "owner");
    expect(store.row(threadId, row.id)?.text).toBe(edit.text);
    expect(reacted.text).toBe(edit.text);
    expect(store.row(threadId, row.id)?.reactions).toHaveLength(1);
  } finally { await chat.close(); }
});

it("links the older bot question and its recent reply once for the whole page", async () => {
  const { createChat } = await vi.importActual<any>("./chat.mjs");
  const { presentHistory } = await vi.importActual<any>("./screen-talk.mjs");
  const { store, bot } = fixture();
  const { threadId } = bot;
  const comm = { withBotId: "peer", withName: "Peer", withColor: "", groupId: "room", taskId: "task" };
  const question = store.appendMessage(threadId, { kind: "activity", role: "bot", text: "Ready?", comm: { ...comm, peer: "message" } });
  for (let i = 0; i < 240; i++) store.appendMessage(threadId, { kind: "text", role: "bot", text: "Later " + i });
  const reply = store.appendMessage(threadId, { kind: "activity", role: "bot", text: "Yes", comm: { ...comm, peer: "reply" } });
  const host = { ...await services.startHost(), openT3: async (options: Parameters<typeof openT3>[0]) =>
    ({ ...await openT3(options), resume: async () => ({ t3ThreadId: "native", threadId }) }) };
  const chat = await createChat({ root: DATA_DIR, bot, host, record: { store }, screenOnly: true,
    lookup: () => ({ ...bot, cwd: DATA_DIR }), context: () => "", pin() {}, emit() {}, bind() {}, imported() {} });
  try {
    const screen = await chat.screen();
    const recent = chat.snapshot().bots[0].messages;
    expect(recent).not.toContainEqual(question);
    expect(recent.at(-1).id).toBe(reply.id);
    const reads = vi.spyOn(store, "activePath");
    const page = { items: ["ask", "second"].map(id => ({
      type: "dynamic_tool", toolName: "mcp__agents__ask_bot", id, status: "completed",
      input: { bot_id: "peer", message: "Ready?" }, output: [{ type: "text", text: "Peer replied:\nYes" }],
    })) };
    presentHistory(page, screen);
    expect(reads).toHaveBeenCalledOnce();
    for (const item of page.items) {
      expect(item.output).toMatchObject({ sentMessage: expect.stringContaining("Yes") });
      expect(screen.links.get(item.id)).toEqual({ peer: true, id: question.id, reply: reply.id });
    }
    expect(chat.paged()).toBe(true);
  } finally { await chat.close(); }
});

it("omits a queued user row that joins an in-progress history read", async () => {
  const { createChat } = await vi.importActual<any>("./chat.mjs");
  const { store, bot } = fixture();
  const { threadId } = bot;
  for (let i = 0; i < 300; i++) store.appendMessage(threadId, { role: "bot", kind: "text", text: "saved " + i });
  const chat = await createChat({ root: DATA_DIR, bot, host: await services.startHost(), record: { store }, screenOnly: true,
    lookup: () => ({ ...bot, cwd: DATA_DIR }), context: () => "", pin() {}, emit() {}, bind() {}, imported() {} });
  try {
    const background = chat.expand();
    const queued = store.appendMessage(threadId, { role: "user", kind: "text", text: "queued", sendId: "receipt" });
    await Promise.all([background, chat.expand(queued.id)]);
    expect(chat.snapshot().bots[0].messages).toHaveLength(300);
    expect(store.activePath(threadId).at(-1)?.id).toBe(queued.id);
  } finally { await chat.close(); }
});
