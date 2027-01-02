import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterAll, afterEach, expect, it, vi } from "vitest";

import { mentionedBots, typedText } from "../shared/room-routing.ts";
import { waitForPeerReply } from "./ask-bot.ts";
import { peerAgentsSystemPrompt, peerTurnPrompt } from "./chief-of-staff.ts";
import { rootForStart } from "./comms-root.ts";
import type { RuntimeEvent } from "./contracts.ts";
import { receiptSnapshot } from "./delegation-ledger.ts";
import { _resetPending } from "./delegations.ts";
import { createInternalRoutes } from "./internal-routes.ts";
import { KEEP_GOING_INTERVAL_MS, KeepGoing } from "./keep-going.ts";
import { sectionKey, Store } from "./store.ts";
import { seedTaskResumePacket } from "./task-state-fold.ts";
import { AGENTS_IDENTITY, listAgentsTools } from "./testing/agents-tools.ts";
import { evalSlice, sliceBetween } from "./testing/source-slice.ts";
import { testHome } from "./testing/test-home.ts";
import { mayUseTool } from "./tool-access.ts";
import { turnAudience } from "./turn-audience.ts";
import { turnStartedByUser } from "./turn-context.ts";
import { turnRegistry } from "./turn-registry.ts";
import { ownTurnReply } from "./turn-reply.ts";

const store = new Store(() => ({ instanceId: "test", model: "fake" }));
const source = store.createBot({ name: "Ava" });
const { id: botId, threadId } = source;
vi.stubEnv("OMB_BOT_ID", botId);
vi.stubEnv("OMB_THREAD_ID", threadId);
vi.stubEnv("OMB_COMMS_TOKEN", "fixture");
vi.stubEnv("OMB_HARNESS_URL", "https://fixture.invalid");
const { handle } = await import("./drivers/agents-proxy.ts");

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  turnRegistry.settle("source");
  turnRegistry.settle("other");
  _resetPending();
});
afterAll(() => vi.unstubAllEnvs());

function begin(text: string, depth = 0) {
  const line = store.appendMessage(threadId, { role: "user", kind: "text", text });
  const rootId = rootForStart(threadId, { kind: "human", messageKey: line.id });
  turnRegistry.start("source", { botId, threadId, turnLineId: line.id, owner: depth ? "peer" : "user", typed: !depth, depth, rootId });
  return line;
}

type Deps = Parameters<typeof createInternalRoutes>[0];
async function call(name: "ask_bot" | "set_keep_going", args: object, extra: Partial<Deps>) {
  const routes = createInternalRoutes({
    store, commsBus: { store, broadcast: vi.fn() }, MAX_COMMS_DEPTH: 4, readOnlyTurn: () => false,
    connectorThread: store.conversationForBot.bind(store), broadcast: vi.fn(), wireBot: () => source, ...extra,
  } as Deps);
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const req = Readable.from([Buffer.from(String(init.body))]) as IncomingMessage;
    let status = 0;
    let body = "";
    const res = {
      writeHead(code: number) { status = code; },
      end(text: string) { body = text; },
    } as unknown as ServerResponse;
    await (name === "ask_bot" ? routes.askBot : routes.setKeepGoing)(req, res);
    return new Response(body, { status });
  });
  const out = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  await handle({ id: 5, method: "tools/call", params: { name, arguments: args } });
  const { result } = JSON.parse(String(out.mock.calls.at(-1)![0]));
  out.mockRestore();
  return { text: result.content[0].text as string, isError: result.isError as boolean };
}

it.each(["normal", "failed", "silent", "busy"])("reports what happened when the peer was %s", async (outcome) => {
  const target = store.createBot({ name: "Ben" });
  const line = begin("Check with Ben.");
  const normal = "The count is seven.";
  const dispatch = vi.fn();
  if (outcome === "busy") {
    const earlier = store.appendMessage(target.threadId, { role: "user", kind: "text", text: "Draft my weekly agenda." });
    store.setActivity(target.id, "working", target.threadId);
    turnRegistry.start("other", { botId: target.id, threadId: target.threadId, turnLineId: earlier.id, owner: "user", typed: true, depth: 0 });
  }
  const reply = await call("ask_bot", { bot_id: target.id, message: "What is the count?" }, {
    runDelegatedTurn: dispatch,
    askBotAndWait: async (id) => {
      dispatch(id);
      let emit: (e: RuntimeEvent) => void;
      const turnId = "turn-" + outcome;
      const turn = ownTurnReply(() => false);
      turn.claim(turnId);
      const event = { eventId: outcome, createdAt: new Date().toISOString(), threadId: target.threadId, turnId, provider: "codex" } as const;
      return waitForPeerReply({
        threadId: target.threadId, botName: target.name, userName: () => "Owner",
        subscribe(listener) { emit = listener; return () => {}; }, fold: turn.fold,
        start: async () => {
          if (outcome === "failed") throw new Error("Engine offline");
          emit({ ...event, type: "turn.started" });
          if (outcome === "normal") emit({ ...event, type: "item.completed", itemType: "assistant_text", text: normal });
          emit({ ...event, type: "turn.completed", ok: true });
        },
        adopt: () => undefined, fail: vi.fn(),
      });
    },
  });
  const receipt = receiptSnapshot().find(r => r.source?.turnId === "source");
  expect(receipt, reply.text).toBeDefined();
  if (outcome === "busy") {
    expect(dispatch).not.toHaveBeenCalled();
    expect(receipt?.status).toBe("queued");
    expect(reply.text).toContain(receipt!.id);
    expect(reply.text).not.toMatch(/is working on it/);
  } else if (outcome === "normal") {
    expect(receipt?.status).toBe("done");
    expect(reply.text).toContain(normal);
    const rows = store.activePath(threadId);
    expect(rows.slice(rows.indexOf(line) + 1).some(row => row.text?.includes(normal))).toBe(true);
  } else {
    expect(receipt?.status).toBe("failed");
    expect(reply.text).not.toMatch(/Ben replied:|user sees this reply/);
  }
});

const wiring = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const max = Number(/const MAX_COMMS_DEPTH = (\d+);/.exec(wiring)![1]);
const part = (from: string, to: string) => sliceBetween(wiring, from, to, "index.ts");

it.each(["first", "limited", "cap"])("does not treat a peer's sender as a user tag (%s)", async (kind) => {
  const target = store.createBot({ name: "Ben" });
  begin("Ask Ben for the forecast.", kind === "cap" ? max - 1 : 0);
  let text = "";
  let commsDepth = 0;
  let transcript = "";
  let peerForum: { scope: "private" | "guest"; sourceThreadId: string } | undefined;
  const reply = await call("ask_bot", { bot_id: target.id, message: "Check the forecast." }, {
    forumScope: () => kind === "limited" ? "guest" : "private",
    askBotAndWait: async (_, prompt, depth, _from, peer) => {
      text = prompt;
      commsDepth = depth + 1;
      transcript = peer!.transcriptText!;
      peerForum = { sourceThreadId: threadId, scope: peer!.forumScope as "private" | "guest" };
      return { replied: true, text: "Clear." };
    },
  });
  expect(reply.isError, reply.text).toBe(false);
  const privateHelper = peerForum?.scope === "guest";
  const { scope, guestRoster } = turnAudience({
    botId: target.id, threadId: target.threadId, chat: { kind: "private" }, webhook: false,
    readOnly: false, guestStarted: false, privateHelper, peer: peerForum, inGroup: false,
    roomBots: () => new Set(), sharedBot: () => false,
  });
  const env = { ...AGENTS_IDENTITY, OMB_BOT_ID: target.id, OMB_THREAD_ID: target.threadId, OMB_TOOL_ROLE: scope.role,
    OMB_TURN_DEPTH: String(commsDepth), OMB_PRIVATE_HELPER: privateHelper ? "1" : "0" };
  const tag = evalSlice<string>({
    bot: target, roster: store.bots, sectionKey, integrations: { agents: { env } }, role: scope.role, text,
    userMessage: { text: transcript }, readOnly: false, webhook: false, MAX_COMMS_DEPTH: max, commsDepth,
    opts: { commsAsk: true, commsDepth, peerForum }, mentionedBots, typedText, turnStartedByUser, mayUseTool,
    peerAgentsSystemPrompt, peerTurnPrompt, guestRoster,
  }, part("const sectionPeers = roster.filter(", "if (instance.adapter.capabilities.agentsMcp") +
    part("const canMessage = !readOnly && mayUseTool", "const credentialPrompt =") +
    "return " + part("(tagged.length\n", " +\n          joinedLessons"), "peer prompt");
  const names = (await listAgentsTools(env)).map(tool => tool.name);
  expect(transcript).toBe("Check the forecast.");
  expect(names.includes("ask_bot")).toBe(kind === "first");
  expect(tag).not.toMatch(/user tagged/);
});

it.each([false, true])("describes the next step with an engine failure = %s", async (failed) => {
  let now = Date.parse("2026-12-30T00:00:00Z");
  const line = begin("Write a report");
  const task = seedTaskResumePacket({ botId, threadId, text: line.text!, messageId: line.id, turnsAtWrite: 1, now });
  delete task.instructionStep;
  task.plan = [{ step: "Compile sources", status: "active" }, { step: "Write report", status: "pending" }];
  task.nextAction = "Compile sources";
  const calls: string[] = [];
  const keepGoing = new KeepGoing({
    file: join(testHome(), `report-${failed}.json`), now: () => now, deviceId: () => "device",
    botThreadId: () => threadId, busy: () => !!turnRegistry.current(threadId, botId),
    queuedSends: () => false, wakesPaused: () => false, packet: () => task,
    usage: async () => ({ observedAt: new Date(now).toISOString(), windows: [{ id: "five_hour", usedPercent: 5, resetsAt: null }] }),
    livePanes: async () => 0, dispatch: async (_, prompt) => { calls.push(prompt); },
    paused: vi.fn(), waiting: vi.fn(), changed: vi.fn(), log: vi.fn(),
  });
  keepGoing.turnStarted(botId, threadId, true);
  const reply = await call("set_keep_going", { on: true }, { keepGoing, taskPacketForWrite: () => task });
  expect(reply.isError, reply.text).toBe(false);
  if (failed) task.blockers = [{ kind: "engine", note: "Engine failed before completing this step" }];
  turnRegistry.settle("source");
  now += KEEP_GOING_INTERVAL_MS;
  const result = await keepGoing.check(botId);
  const step = keepGoing.receipts(botId).at(-1)?.step;
  expect(calls).toHaveLength(1);
  expect(result).toEqual({ dispatched: step });
  expect(calls[0]).toContain(step);
  if (/starts the next pending step/i.test(reply.text)) expect(step).toBe(task.plan.find(row => row.status === "pending")?.step);
});
