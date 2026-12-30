import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { noteOlderRows } from "./cold-thread.ts";
import type { CommsBus } from "./comms-visibility.ts";
import { DATA_DIR } from "./config.ts";
import type { ProviderAdapter } from "./contracts.ts";
import { _loadPending, _pendingCount, _resetPending, bindPeerTurn, discardOrphanedDelegations, drainDelegations, drainWaitingOn, findDelegationReceipt, finishDelegatedTurn, pendingDelegationInfo, pollDelegation, settleOrphans, stopPeerTasks, updateReceipt } from "./delegations.ts";
import { createInternalRoutes } from "./internal-routes.ts";
import { PaneWakeScheduler } from "./pane-wake.ts";
import { requestPeerApproval, resolvePeerComms } from "./peer-approval.ts";
import { queuePeer } from "./peer-inbox.ts";
import { composeUserTurnPrompt } from "./replies.ts";
import { _resetSteerQueue, queueSteeredMessage } from "./steer-queue.ts";
import { Store, type BotRecord } from "./store.ts";
import { deferred } from "./testing/fragile.ts";
import { removeTestData } from "./testing/test-home.ts";
import { turnRegistry } from "./turn-registry.ts";

type Steer = NonNullable<ProviderAdapter["steer"]>;
const steer = vi.fn<Steer>();
const run = vi.fn<Parameters<typeof drainDelegations>[3]>();
let store: Store;
let from: BotRecord;
let other: BotRecord;
let target: BotRecord;
let bus: CommsBus;

beforeEach(() => {
  removeTestData(DATA_DIR);
  _resetPending();
  _resetSteerQueue();
  store = new Store(() => ({ instanceId: "test", model: "fake" }));
  from = store.createBot({ name: "Sender" });
  other = store.createBot({ name: "Second" });
  target = store.createBot({ name: "Receiver" });
  store.setActivity(target.id, "working", target.threadId);
  turnRegistry.prepare({ botId: target.id, threadId: target.threadId, owner: "user", depth: 0, typed: true });
  turnRegistry.bindAdapter(target.threadId, { capabilities: { queueing: true, steerConsumed: true } as ProviderAdapter["capabilities"], steer });
  turnRegistry.started("live", target.threadId);
  steer.mockReset().mockImplementation(async (_threadId, _text, consumed) => { consumed?.(true); return true; });
  run.mockReset();
  bus = { store, broadcast: () => {} };
});

afterEach(() => {
  turnRegistry.settle("live");
  turnRegistry.settle("next");
  turnRegistry.settle("source");
  _resetSteerQueue();
  _resetPending();
  vi.useRealTimers();
});

function send(sender = from, message = "Which tests failed?", options: { webhook?: boolean; guest?: boolean } = {}) {
  const queued = queuePeer(bus, sender, { toBotId: target.id, message, depth: 0, forumScope: options.guest ? "guest" : "private" },
    4, sender.threadId, { kind: "ask", ready: true, webhook: options.webhook }, () => true, () => drainWaitingOn(bus, bus, run));
  drainWaitingOn(bus, bus, run);
  return queued.id!;
}

function idle() {
  turnRegistry.settle("live");
  store.setActivity(target.id, "idle");
  drainWaitingOn(bus, bus, run);
}

type RouteDeps = Partial<Parameters<typeof createInternalRoutes>[0]>;
async function call(method: "askBot" | "delegateBot", receiver: BotRecord, toBotId: string, message: string, extra: RouteDeps = {}) {
  const deps: Partial<Parameters<typeof createInternalRoutes>[0]> = {
    store, commsBus: bus, approvalBus: bus, MAX_COMMS_DEPTH: 4, readOnlyTurn: () => false,
    resolveCommsCaller: () => ({ botId: receiver.id, threadId: receiver.threadId }),
    connectorThread: (botId, threadId) => store.conversationForBot(botId, threadId),
    runDelegatedTurn: run, ...extra,
  };
  const routes = createInternalRoutes(deps as Parameters<typeof createInternalRoutes>[0]);
  const req = new EventEmitter() as IncomingMessage;
  let output = "";
  const res = { writeHead() {}, getHeader() {}, setHeader() {}, end(text: string) { output = text; } } as unknown as ServerResponse;
  const done = routes[method](req, res);
  req.emit("data", JSON.stringify({ toBotId, message }));
  req.emit("end");
  await done;
  return JSON.parse(output);
}

function answer(id: string, sender = from, message = "Only the import test.", receiver = target) {
  return call("delegateBot", receiver, `reply:${sender.id}:${id}`, message);
}

it("keeps an incoming question queued without offering a reply tool the receiver lacks", () => {
  turnRegistry.adapter("live")!.capabilities.ownToolsOnly = true;
  const id = send();
  expect(steer.mock.calls[0]![1]).toContain("Which tests failed?");
  expect(steer.mock.calls[0]![1]).not.toContain("delegate_bot");
  idle();
  expect(findDelegationReceipt(id)?.state).not.toBe("done");
});

it("offers a waiting ask once and sends only the named tool reply to the asking chat", async () => {
  const id = send();
  drainWaitingOn(bus, bus, run);
  expect(steer).toHaveBeenCalledOnce();
  expect(steer.mock.calls[0]![1]).toContain(id);
  expect(steer.mock.calls[0]![1]).toContain("Which tests failed?");
  expect(steer.mock.calls[0]![3]?.fromUser).toBeFalsy();
  expect(turnRegistry.get("live")?.typed).toBe(false);
  store.appendMessage(target.threadId, { role: "bot", kind: "text", text: "Your personal answer." });
  expect(await answer(id)).toMatchObject({ replied: true });
  expect(findDelegationReceipt(id)).toMatchObject({ state: "done", result: "Only the import test." });
  expect(pendingDelegationInfo(id)).toBeNull();
  expect(store.messagesFor(from.threadId).filter(row => row.comm?.peer === "reply").map(row => row.text)).toEqual(["Only the import test."]);
  expect(store.messagesFor(target.threadId).filter(row => row.text === "Only the import test.")).toHaveLength(0);
  idle();
  expect(run).not.toHaveBeenCalled();
});

it("keeps two senders distinct and refuses wrong, repeated and late answers", async () => {
  const first = send();
  const second = send(other, "Which file?");
  expect(steer).toHaveBeenCalledTimes(2);
  expect((await answer(second)).error).toBeTruthy();
  expect((await answer(second, other, "second")).replied).toBe(true);
  expect((await answer(second, other, "again")).error).toBeTruthy();
  expect(findDelegationReceipt(second)?.result).toBe("second");
  idle();
  expect(run).toHaveBeenCalledOnce();
  expect(run.mock.calls[0]![5]).toBe(first);
  expect((await answer(first)).error).toBeTruthy();
});

it("respects approval and the source's Stop even when a receipt is late", async () => {
  store.patchBot(from.id, { approvePeerComms: true });
  const id = send();
  expect(steer).not.toHaveBeenCalled();
  const request = store.messagesFor(from.threadId).find(row => row.card?.requestId)!.card!.requestId!;
  resolvePeerComms(bus, request, "allow");
  await vi.waitFor(() => expect(steer).toHaveBeenCalledOnce());
  stopPeerTasks(bus, from.threadId, vi.fn());
  expect((await answer(id)).error).toBeTruthy();
  idle();
  expect(run).not.toHaveBeenCalled();
});

it.each(["webhook", "guest", "room", "person", "unsupported"])("preserves the existing queue for %s", reason => {
  if (reason === "room") store.setActivity(target.id, "working", "room");
  if (reason === "person") queueSteeredMessage(target.id, target.threadId, "Mine first");
  if (reason === "unsupported") turnRegistry.adapter("live")!.capabilities.steerConsumed = false;
  send(from, "check", { webhook: reason === "webhook", guest: reason === "guest" });
  expect(steer).not.toHaveBeenCalled();
  idle();
  expect(run).toHaveBeenCalledTimes(reason === "person" ? 0 : 1);
});

it("keeps the oldest ready message ahead of a pending helper report", () => {
  vi.useFakeTimers();
  const wake = vi.fn();
  const pane = new PaneWakeScheduler({ enabled: () => true, busy: () => false, hasNotes: () => true, wake });
  bus.beforePeer = (bot, thread, resume) => pane.beforePeer(bot, thread, resume);
  const first = send();
  send(other);
  pane.noteArrived(target.id, target.threadId);
  idle();
  expect(run.mock.calls[0]?.[5]).toBe(first);
  expect(wake).not.toHaveBeenCalled();
});

it("delivers a held delegation while the sender is still working", async () => {
  turnRegistry.start("source", { botId: from.id, threadId: from.threadId, owner: "user", depth: 0 });
  const result = await call("delegateBot", from, target.id, "Review my report.");
  expect(result.queued).toBe(true);
  expect(steer).toHaveBeenCalledOnce();
  expect(steer.mock.calls[0]![1]).toContain(`bot_id="reply:${from.id}:${result.taskId}"`);
  expect((await answer(result.taskId)).replied).toBe(true);
  drainDelegations(bus, bus, from.threadId, run);
  idle();
  expect(run).not.toHaveBeenCalled();
});

it("returns a refused steer to its original queue and keeps just one status row", async () => {
  steer.mockResolvedValueOnce(false);
  const id = send();
  await Promise.resolve();
  expect(findDelegationReceipt(id)?.state).toBe("ready");
  expect((await answer(id)).error).toBeTruthy();
  idle();
  expect(run.mock.calls[0]?.[1]).toContain("Which tests failed?");
  expect(store.messagesFor(from.threadId).filter(row => row.comm?.taskId === id)).toHaveLength(1);
});

it("never offers a message to a turn that reads for a guest", async () => {
  turnRegistry.start("source", { botId: from.id, threadId: from.threadId, owner: "user", depth: 0 });
  await call("askBot", from, target.id, "Private work", { guestTurn: bot => bot === target.id });
  expect(steer).not.toHaveBeenCalled();
  idle();
  expect(run).toHaveBeenCalledOnce();
});

it("marks a stopped receiver's live handoff cancelled before a late reply", async () => {
  const id = send();
  store.patchBot(target.id, { paneWakePaused: true });
  expect((await answer(id)).error).toBeTruthy();
  store.patchBot(target.id, { paneWakePaused: false });
  idle();
  expect(findDelegationReceipt(id)?.state).toBe("dropped");
  expect(run).not.toHaveBeenCalled();
});

it("cannot reply from a different turn, even if it has the right pair and full id", async () => {
  const id = send();
  turnRegistry.start("next", { botId: target.id, threadId: target.threadId, owner: "user", depth: 0 });
  expect((await answer(id)).error).toBeTruthy();
  expect(findDelegationReceipt(id)?.state).toBe("ready");
});

it("keeps a sender's second hop under the existing depth limit", async () => {
  turnRegistry.start("source", { botId: from.id, threadId: from.threadId, owner: "peer", depth: 4 });
  expect((await call("delegateBot", from, target.id, "loop")).error).toContain("4 hops");
  expect(steer).not.toHaveBeenCalled();
});

it("refuses a bypass of the approval gate while the verdict is open", async () => {
  store.patchBot(from.id, { approvePeerComms: true });
  const id = send();
  expect((await answer(id)).error).toBeTruthy();
  resolvePeerComms(bus, store.messagesFor(from.threadId).find(row => row.card)?.card!.requestId!, "deny");
  await Promise.resolve();
  expect(steer).not.toHaveBeenCalled();
  expect(findDelegationReceipt(id)?.state).toBe("refused");
  idle();
  expect(run).not.toHaveBeenCalled();
});

it("does not lose an unrelated message if one exchange fails to write", async () => {
  const first = send();
  const second = send(other);
  const append = vi.spyOn(store, "appendMessage").mockImplementationOnce(() => { throw new Error("disk full"); });
  await expect(answer(first)).rejects.toThrow("disk full");
  append.mockRestore();
  expect((await answer(second, other)).replied).toBe(true);
  idle();
  expect(run.mock.calls.map(call => call[5])).toEqual([first]);
});

it("preserves the person's turn on a refused steer", async () => {
  expect(turnRegistry.get("live")?.typed).toBe(true);
  steer.mockResolvedValueOnce(false);
  send();
  await Promise.resolve();
  expect(turnRegistry.get("live")?.typed).toBe(true);
});

it("keeps arrival order across an earlier steer and a later refusal", async () => {
  const first = send();
  steer.mockResolvedValueOnce(false);
  send(other);
  await Promise.resolve();
  idle();
  expect(run.mock.calls[0]?.[5]).toBe(first);
});

it.each([true, false])("keeps the earlier handoff first when its read verdict comes after idle (%s)", async read => {
  steer.mockResolvedValueOnce(true);
  const first = send();
  steer.mockResolvedValueOnce(false);
  send(other);
  await Promise.resolve();
  idle();
  expect(run).not.toHaveBeenCalled();
  steer.mock.calls[0]![2]?.(read);
  expect(run.mock.calls.map(call => call[5])).toEqual([first]);
});

it("settles every other handoff if the first cannot append", () => {
  send();
  const second = send(other);
  const append = vi.spyOn(store, "appendMessage").mockImplementationOnce(() => { throw new Error("disk full"); });
  try { turnRegistry.settle("live"); } finally { append.mockRestore(); }
  expect(findDelegationReceipt(second)?.state).toBe("ready");
});

it("does not strand a handoff when a turn id is used again", () => {
  const id = send();
  turnRegistry.start("live", { botId: target.id, threadId: target.threadId, owner: "user", depth: 0 });
  idle();
  expect(run.mock.calls.map(c => c[5])).toEqual([id]);
});

it("does not reply after the source chat becomes shared", async () => {
  let guests = false;
  turnRegistry.start("source", { botId: from.id, threadId: from.threadId, owner: "user", depth: 0 });
  const { taskId } = await call("askBot", from, target.id, "check", { readByGuests: bot => guests && bot === from.id });
  expect(steer).toHaveBeenCalledOnce();
  guests = true;
  expect((await answer(taskId)).error).toBeTruthy();
  idle();
  expect(run).not.toHaveBeenCalled();
});

it.each(["live", "after idle"])("reads a body once across a taken notice and the later reply turn with confirmation %s", when => {
  const body = "Verify ticket 19324.";
  const sent: string[] = [];
  run.mockImplementationOnce((_to, prompt, _depth, _thread, group, id, _sender, transcriptText) => {
    updateReceipt(id, { state: "running", status: "running" });
    const userMessage = store.appendMessage(target.threadId, {
      role: "user", kind: "text", text: transcriptText, from: { botId: from.id, name: from.name, color: from.color },
      comm: { groupId: group!.id, withBotId: from.id, withName: from.name, withColor: from.color },
    });
    sent.push(composeUserTurnPrompt(prompt, { userMessage, messages: [userMessage] }));
    expect(composeUserTurnPrompt(prompt, { userMessage, messages: [userMessage], replayedTranscript: [] })).toContain(body);
  });
  if (when === "after idle") steer.mockResolvedValueOnce(true);
  const id = send(from, body);
  idle();
  if (when === "after idle") steer.mock.calls[0]![2]?.(true);
  expect(run.mock.calls[0]?.[5]).toBe(id);
  expect(run.mock.calls[0]?.[7]).toBe(body);
  expect(sent[0]).toContain(id);
  const prompts = [...steer.mock.calls.map(c => c[1]), ...sent];
  expect(prompts.filter(s => s.includes(body))).toHaveLength(1);
});

it("never leaves a steered receipt on a failed status write", () => {
  const id = "broken-status";
  const append = vi.spyOn(store, "appendMessage").mockImplementationOnce(() => { throw new Error("disk full"); });
  try {
    expect(() => queuePeer(bus, from, { toBotId: target.id, message: "check", depth: 0, forumScope: "private" }, 4,
      from.threadId, { id, kind: "ask", ready: true }, () => true, () => {})).toThrow("disk full");
  } finally { append.mockRestore(); }
  idle();
  expect(findDelegationReceipt(id)?.state).not.toBe("steered");
});

it("drops a waiting approval on Stop and ignores a later yes", async () => {
  store.patchBot(from.id, { approvePeerComms: true });
  const id = send();
  const request = store.messagesFor(from.threadId).find(row => row.card?.requestId)!.card!.requestId!;
  stopPeerTasks(bus, from.threadId, vi.fn());
  resolvePeerComms(bus, request, "allow");
  await Promise.resolve();
  idle();
  expect(steer).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
  expect(findDelegationReceipt(id)?.state).toBe("dropped");
});

it("closes just the cancelled ask when the receiver stops before approval", async () => {
  store.patchBot(from.id, { approvePeerComms: true });
  const id = send();
  const second = requestPeerApproval(bus, from, other, "Another question", "ask_bot");
  const cards = () => store.messagesFor(from.threadId).flatMap(row => row.card?.requestId ? [row.card] : []);
  const [first, next] = cards();
  store.patchBot(target.id, { paneWakePaused: true });
  expect(findDelegationReceipt(id)?.state).toBe("dropped");
  expect(cards()[0]).toMatchObject({ answered: "deny", dismissed: true });
  expect(resolvePeerComms(bus, first!.requestId!, "allow")).toBe(false);
  expect(resolvePeerComms(bus, next!.requestId!, "allow")).toBe(true);
  await expect(second).resolves.toBe("allow");
  expect(steer).not.toHaveBeenCalled();
});

it("does not offer a repeated task id twice", () => {
  const id = send();
  queuePeer(bus, from, { toBotId: target.id, message: "Which tests failed?", depth: 0, forumScope: "private" }, 4,
    from.threadId, { id, kind: "ask", ready: true }, () => true, () => {});
  expect(steer).toHaveBeenCalledOnce();
});

it("cannot answer from a personal turn after moving to a room", async () => {
  const id = send();
  store.setActivity(target.id, "working", "room");
  expect((await answer(id)).error).toBeTruthy();
});

it("offers an approved ask if the receiver was idle before the yes", async () => {
  turnRegistry.start("source", { botId: from.id, threadId: from.threadId, owner: "user", depth: 0 });
  store.patchBot(from.id, { approvePeerComms: true });
  store.setActivity(target.id, "idle");
  const reply = call("askBot", from, target.id, "Approved work");
  const request = () => store.messagesFor(from.threadId).find(row => row.card)?.card?.requestId;
  await vi.waitFor(() => expect(request()).toBeTruthy());
  expect(steer).not.toHaveBeenCalled();
  store.setActivity(target.id, "working", target.threadId);
  resolvePeerComms(bus, request()!, "allow");
  const { taskId } = await reply;
  expect(steer).toHaveBeenCalledOnce();
  expect((await answer(taskId)).replied).toBe(true);
  idle();
  expect(run).not.toHaveBeenCalled();
});

it("keeps FIFO when the next handoff cannot steer", () => {
  const first = send();
  turnRegistry.adapter("live")!.capabilities.steerConsumed = false;
  send(other);
  idle();
  expect(run.mock.calls[0]?.[5]).toBe(first);
});

it("only marks the matching inbound row in a turn with the same sender", () => {
  const sent: string[] = [];
  run.mockImplementationOnce((_to, prompt, _depth, _thread, group, id, _sender, text) => {
    updateReceipt(id, { state: "running", status: "running" });
    for (const [taskId, body] of [["different", "Another message"], [id, text]] as const) {
      const userMessage = store.appendMessage(target.threadId, {
        role: "user", kind: "text", text: body, from: { botId: from.id, name: from.name, color: from.color },
        comm: { taskId, groupId: group!.id, withBotId: from.id, withName: from.name, withColor: from.color },
      });
      sent.push(composeUserTurnPrompt(taskId === id ? prompt : body!, { userMessage, messages: [userMessage] }));
    }
  });
  const id = send();
  idle();
  expect(sent[0]).toContain("Another message");
  expect(sent[1]).toContain(id);
});

it("keeps an identified reply separate when the engine reports only acceptance", async () => {
  steer.mockImplementationOnce(async (_slot, _text, consumed) => { consumed?.(true, false, true); return true; });
  const id = send();
  expect((await answer(id)).replied).toBe(true);
  idle();
  expect(run).not.toHaveBeenCalled();
});

it("does not give a later turn a reply after the engine's end marker", async () => {
  steer.mockImplementationOnce(async (_slot, _text, consumed) => { consumed?.(true, true); return true; });
  const id = send();
  expect((await answer(id)).error).toBeTruthy();
  idle();
  expect(run.mock.calls[0]?.[5]).toBe(id);
});

it.each(["direct", "queued", "other chat", "settled", "wait returned"])("answers a waiting bot in place, %s", async path => {
  idle();
  const a = from, b = target;
  store.setActivity(a.id, "working", a.threadId);
  turnRegistry.start("source", { botId: a.id, threadId: a.threadId, owner: "user", typed: true, depth: 0 });
  const answer = deferred<{ text: string; replied: boolean }>();
  const started = deferred<string>();
  const begin = (id: string) => {
    store.setActivity(b.id, "working", b.threadId);
    turnRegistry.start("live", { botId: b.id, threadId: b.threadId, owner: "peer", depth: 1 });
    bindPeerTurn(b.threadId, "live");
    started.resolve(id);
  };
  run.mockImplementationOnce((_to, _prompt, _depth, _thread, _group, id) => begin(id));
  const ask = (sender: BotRecord, to: BotRecord, threadId = sender.threadId) =>
    call("askBot", { ...sender, threadId }, to.id, "Which chart?", {
      askBotAndWait: async (_to, _text, _depth, _from, peer) => {
        begin(peer!.taskId!);
        return answer.promise;
      },
    });
  const queued = path === "queued" || path === "wait returned";
  if (queued) store.setActivity(b.id, "working", b.threadId);
  const first = ask(a, b);
  const reply = { text: "The blue chart.", replied: true };
  let wait: Promise<unknown> | undefined;
  if (queued) {
    const { taskId } = await first;
    expect(findDelegationReceipt(taskId)?.state).toBe("ready");
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    wait = pollDelegation(taskId, a.id, a.threadId, 10000, () => undefined, () => b.name);
    if (path === "wait returned") {
      await vi.advanceTimersByTimeAsync(10000);
      expect(await wait).toMatchObject({ body: { status: "queued" } });
    }
    store.setActivity(b.id, "idle");
    drainWaitingOn(bus, bus, run);
  }
  const taskId = await Promise.race([started.promise, first.then(r => r.taskId)]);
  expect(findDelegationReceipt(taskId)?.state).toBe("running");
  if (path === "settled") {
    answer.resolve(reply);
    expect((await first).replied).toBe(true);
  }
  let thread = b.threadId;
  if (path === "other chat") {
    thread = store.createTask(b.id, "Second", false)!.threadId;
    turnRegistry.start("next", { botId: b.id, threadId: thread, owner: "user", depth: 0 });
  }
  const reverse = await ask(b, a, thread);
  const queuedCount = _pendingCount(thread);
  if (queued) {
    finishDelegatedTurn(bus, { taskId, sourceBotId: a.id, sourceThreadId: a.threadId, toBotId: b.id, ask: true }, true, reply.text);
    await vi.advanceTimersByTimeAsync(500);
    await wait;
  } else {
    answer.resolve(reply);
    await first;
  }
  if (path === "direct" || path === "queued") {
    expect({ queuedCount, reply: reverse }).toMatchObject({ queuedCount: 0, reply: expect.not.objectContaining({ taskId: expect.any(String) }) });
    expect(reverse.error ?? reverse.text).toMatch(/answer|reply/i);
  } else {
    expect(reverse.taskId).toBeTruthy();
    expect(queuedCount).toBe(1);
  }
});

it("keeps a new ask back to a live sender on the ordinary depth-counted path", async () => {
  store.setActivity(from.id, "working", from.threadId);
  turnRegistry.prepare({ botId: from.id, threadId: from.threadId, owner: "user", depth: 0 });
  turnRegistry.bindAdapter(from.threadId, turnRegistry.adapter("live")!);
  turnRegistry.started("source", from.threadId);
  const id = send();
  const back = await call("askBot", target, from.id, "Have another look.");
  expect(steer).toHaveBeenCalledOnce();
  expect((await answer(id)).replied).toBe(true);
  turnRegistry.settle("source");
  store.setActivity(from.id, "idle");
  drainWaitingOn(bus, bus, run);
  expect(run.mock.calls[0]?.[5]).toBe(back.taskId);
  expect(run.mock.calls[0]?.[2]).toBe(1);
});

const cases = ["two senders", "restart", "sender Stop", "receiver Stop", "edit", "deleted sender", "deleted target", "model switch", "refused", "usage hold", "answered then crash", "no call", "stale call", "wrong sender", "late read"] as const;

it.each(cases.flatMap(story => Array.from({ length: 20 }, (_, seed) => ({ story, seed }))))("$story, schedule $seed", async ({ story, seed }) => {
  const sender = seed % 2 ? from : other;
  const second = sender === from ? other : from;
  const question = `Question ${seed} ${"x".repeat(13 * seed)}`;
  const response = `Reply ${seed}`;
  const deferred = story === "late read" || story === "model switch" || story === "refused";
  let reads = 0;
  steer.mockImplementation(async (_slot, text, consumed) => {
    if (!deferred) {
      if (seed % 4 < 2) await Promise.resolve();
      if (text.includes(question)) reads++;
      consumed?.(true);
    }
    return story !== "refused";
  });
  const delivered: string[] = [];
  run.mockImplementation((_to, prompt, _depth, source, channel, id, botId, text) => {
    updateReceipt(id, { state: "running", status: "running" });
    const author = store.bot(botId)!;
    const userMessage = store.appendMessage(target.threadId, {
      role: "user", kind: "text", text, from: { botId, name: author.name, color: author.color },
      comm: { groupId: channel!.id, withBotId: botId, withName: author.name, withColor: author.color },
    });
    const request = composeUserTurnPrompt(prompt, { userMessage, messages: [userMessage] });
    if (request.includes(question)) reads++;
    delivered.push(id);
    finishDelegatedTurn(bus, { toBotId: target.id, taskId: id, sourceThreadId: source, sourceBotId: botId, channelId: channel!.id }, true, response);
  });

  const line = store.appendMessage(sender.threadId, { role: "user", kind: "text", text: "Start" });
  const id = send(sender, question);
  for (let n = 0; n < seed % 5; n++) drainWaitingOn(bus, bus, run);
  await Promise.resolve();
  if (story === "two senders") {
    const pair = send(second, "Other request");
    await Promise.resolve();
    const replies = [() => answer(pair, second, "Other reply"), () => answer(id, sender, response)];
    if (seed % 4 < 2) replies.reverse();
    for (const reply of replies) expect((await reply()).replied).toBe(true);
    expect(findDelegationReceipt(pair)?.result).toBe("Other reply");
  }
  if (story === "sender Stop") stopPeerTasks(bus, sender.threadId, vi.fn());
  if (story === "receiver Stop") store.patchBot(target.id, { paneWakePaused: true });
  if (story === "edit") store.branchMessage(sender.threadId, line.id, "Replacement");
  if (story === "deleted sender") store.deleteBot(sender.id);
  if (story === "deleted target") store.deleteBot(target.id);
  if (story === "model switch") {
    store.patchBot(target.id, { pendingModelSelection: { instanceId: "second", model: "other" } });
    steer.mock.calls[0]![2]?.(false);
  }
  if (story === "wrong sender") expect((await answer(id, second)).error).toBeTruthy();
  if (story === "answered then crash") expect((await answer(id, sender, response)).replied).toBe(true);
  if (story === "restart" || story === "answered then crash") {
    _loadPending();
    discardOrphanedDelegations(bus);
    await settleOrphans(bus, noteOlderRows);
  }
  if (story === "usage hold") bus.senderBusy = bot => bot === target.id;
  turnRegistry.settle("live");
  if (story === "late read") {
    reads++;
    steer.mock.calls[0]![2]?.(true);
  }
  if (story === "stale call") turnRegistry.start("next", { botId: target.id, threadId: target.threadId, owner: "user", depth: 0 });
  if (story !== "deleted target") expect((await answer(id, sender, "late")).error).toBeTruthy();
  idle();
  if (story === "usage hold") {
    expect(run).not.toHaveBeenCalled();
    delete bus.senderBusy;
    drainWaitingOn(bus, bus, run);
  }
  await Promise.resolve();
  drainWaitingOn(bus, bus, run);
  const cancelled = ["sender Stop", "receiver Stop", "edit", "deleted sender", "deleted target"].includes(story);
  const terminal = findDelegationReceipt(id);
  expect(terminal?.state).toBe(cancelled ? "dropped" : story === "restart" ? "failed" : "done");
  expect(reads).toBe(1);
  expect(delivered.length).toBeLessThanOrEqual(1);
  const replies = (bot: BotRecord) => store.bot(bot.id) ? store.messagesFor(bot.threadId)
    .filter(row => row.comm?.taskId === id && row.comm.peer === "reply").map(row => row.text) : [];
  expect(replies(sender)).toEqual(cancelled || story === "restart" ? [] : [response]);
  expect(replies(second)).toEqual([]);
});

it("restores the person's scope when a read follows the reply", () => {
  steer.mockImplementationOnce(async (_slot, _text, read) => { read?.(true, true); return true; });
  send();
  expect(turnRegistry.get("live")?.typed).toBe(true);
});

it.each(["limit", "guest", "webhook"])("keeps arrival order when the next request stays queued for %s", why => {
  const first = send();
  if (why === "limit") turnRegistry.get("live")!.limited = true;
  send(other, "Check", { guest: why === "guest", webhook: why === "webhook" });
  expect(steer).toHaveBeenCalledOnce();
  idle();
  expect(run.mock.calls[0]?.[5]).toBe(first);
});

it("keeps the earlier job if another thread uses the same turn id", () => {
  const id = send();
  turnRegistry.start("live", { botId: other.id, threadId: other.threadId, owner: "user", depth: 0 });
  idle();
  expect(run.mock.calls[0]?.[5]).toBe(id);
});

it("reports an interrupted handoff exactly once on restart before a read", async () => {
  steer.mockResolvedValueOnce(true);
  const id = send();
  _loadPending();
  discardOrphanedDelegations(bus);
  await settleOrphans(bus, noteOlderRows);
  steer.mock.calls[0]![2]?.(true);
  idle();
  expect(run).not.toHaveBeenCalled();
  expect(findDelegationReceipt(id)?.result).toBe("interrupted by a restart");
  const rows = store.messagesFor(from.threadId).filter(row => row.comm?.taskId === id);
  expect(rows).toHaveLength(1);
  expect(rows[0]?.tool?.name).toBe("interrupted by a restart");
});

it("sends the original context once to a replacement engine", () => {
  const sent: string[] = [];
  run.mockImplementationOnce((_to, prompt, _depth, _thread, group, id, _sender, text) => {
    updateReceipt(id, { state: "running", status: "running" });
    const userMessage = store.appendMessage(target.threadId, {
      role: "user", kind: "text", text, from: { botId: from.id, name: from.name, color: from.color },
      comm: { groupId: group!.id, withBotId: from.id, withName: from.name, withColor: from.color },
    });
    sent.push(composeUserTurnPrompt(prompt, { userMessage, messages: [userMessage] }));
  });
  const question = "Check this on the new engine.";
  send(from, question);
  store.patchBot(target.id, { pendingModelSelection: { instanceId: "second", model: "other" } });
  idle();
  expect(target.modelSelection.instanceId).toBe("second");
  expect(sent).toHaveLength(1);
  expect(sent[0]?.split(question)).toHaveLength(2);
});

it("keeps the original incoming line under the receiver's handoff chip", async () => {
  const id = send();
  expect((await answer(id)).replied).toBe(true);
  idle();
  const rows = store.messagesFor(target.threadId);
  const lines = rows.filter(row => row.role === "user" && row.from?.botId === from.id);
  expect(lines).toHaveLength(1);
  expect(lines[0]?.text).toBe("Which tests failed?");
  expect(rows[rows.indexOf(lines[0]!) - 1]?.comm?.peer).toBe("from");
});

it("does not start another live exchange when the receiver delegates back", async () => {
  store.setActivity(from.id, "working", from.threadId);
  turnRegistry.prepare({ botId: from.id, threadId: from.threadId, owner: "user", depth: 0 });
  turnRegistry.bindAdapter(from.threadId, turnRegistry.adapter("live")!);
  turnRegistry.started("source", from.threadId);
  const id = send();
  const back = await call("delegateBot", target, from.id, "Have another look.");
  expect(steer).toHaveBeenCalledOnce();
  expect((await answer(id)).replied).toBe(true);
  turnRegistry.settle("source");
  store.setActivity(from.id, "idle");
  drainDelegations(bus, bus, target.threadId, run);
  expect(run.mock.calls[0]?.[5]).toBe(back.taskId);
  expect(run.mock.calls[0]?.[2]).toBe(1);
});

it("lets an older ready handoff go first when a helper wakes before queue drain", async () => {
  vi.useFakeTimers();
  const wake = vi.fn();
  const pane = new PaneWakeScheduler({ enabled: () => true, busy: () => !!target.busy, hasNotes: () => true, wake });
  bus.beforePeer = (bot, thread, resume) => pane.beforePeer(bot, thread, resume);
  const first = send();
  pane.noteArrived(target.id, target.threadId);
  turnRegistry.settle("live");
  store.setActivity(target.id, "idle");
  await vi.advanceTimersToNextTimerAsync();
  drainWaitingOn(bus, bus, run);
  expect(wake).not.toHaveBeenCalled();
  expect(run.mock.calls[0]?.[5]).toBe(first);
});

it.each(["reply", "fallback"])("keeps one incoming chip after a failed body write and a later %s", async next => {
  const id = send();
  const batch = vi.spyOn(store, "appendTogether").mockImplementationOnce(() => { throw new Error("disk full"); });
  try { await expect(answer(id)).rejects.toThrow("disk full"); } finally { batch.mockRestore(); }
  expect(store.messagesFor(target.threadId).some(row => row.comm?.peer === "from")).toBe(false);
  if (next === "reply") expect((await answer(id)).replied).toBe(true);
  else {
    idle();
    expect(run.mock.calls[0]?.[5]).toBe(id);
  }
  expect(store.messagesFor(target.threadId).filter(row => row.comm?.peer === "from")).toHaveLength(1);
  const channel = store.dmGroup(from.id, target.id)!;
  expect(store.messagesFor(channel.threadId).filter(row => row.from?.botId === from.id)).toHaveLength(1);
});

it("ends the waiting line when the source cannot be read at fallback", () => {
  const id = send();
  const path = vi.spyOn(store, "onActivePath").mockImplementationOnce(() => { throw new Error("read failed"); });
  try { turnRegistry.settle("live"); } finally { path.mockRestore(); }
  expect(findDelegationReceipt(id)?.state).toBe("failed");
  const chip = store.messagesFor(from.threadId).find(row => row.comm?.taskId === id);
  expect(chip?.tool?.name).toBe(findDelegationReceipt(id)?.result);
});

it.each(["guest", "webhook"])("persists both %s requests around a live message across restart", async why => {
  const opts = { guest: why === "guest", webhook: why === "webhook" };
  const before = send(from, "first", opts);
  send(other, "private");
  const after = send(from, "second", opts);
  expect(steer).toHaveBeenCalledOnce();
  _loadPending();
  for (const id of [before, after]) {
    expect(findDelegationReceipt(id)).toMatchObject({ state: "ready", sourceThreadId: from.threadId, toBotId: target.id });
  }
  discardOrphanedDelegations(bus);
  await settleOrphans(bus, noteOlderRows);
  for (const id of [before, after]) {
    expect(findDelegationReceipt(id)?.state).toBe("dropped");
    const rows = store.messagesFor(from.threadId).filter(row => row.comm?.taskId === id);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.tool?.name).toContain("dropped");
  }
  idle();
  expect(run).not.toHaveBeenCalled();
});

it("keeps the helper report if the waiting peer is stopped", async () => {
  vi.useFakeTimers();
  const wake = vi.fn();
  const pane = new PaneWakeScheduler({ enabled: () => true, busy: () => !!target.busy, hasNotes: () => true, wake });
  bus.beforePeer = (bot, thread, resume) => pane.beforePeer(bot, thread, resume);
  send();
  pane.noteArrived(target.id, target.threadId);
  turnRegistry.settle("live");
  store.setActivity(target.id, "idle");
  await vi.advanceTimersToNextTimerAsync();
  expect(wake).not.toHaveBeenCalled();
  stopPeerTasks(bus, from.threadId, vi.fn());
  drainWaitingOn(bus, bus, run);
  pane.settled();
  await vi.advanceTimersToNextTimerAsync();
  expect(run).not.toHaveBeenCalled();
  expect(wake).toHaveBeenCalledOnce();
});
