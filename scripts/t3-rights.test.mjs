import { createConnection } from "node:net";
import { once } from "node:events";
import { Readable } from "node:stream";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { history } from "../server/t3/history.ts";
import { openTools } from "../server/t3/tools.mjs";
import { threadStarts } from "../server/t3/starts.mjs";
import { chatWriters } from "../server/t3/writers.mjs";
import { createBotChatRoutes } from "../server/bot-chat-routes.ts";
import { createInternalRoutes } from "../server/internal-routes.ts";
import { createRoomLanes } from "../server/room-lane.ts";
import { turnRegistry } from "../server/turn-registry.ts";
import { rootForStart } from "../server/comms-root.ts";
import { canDeleteWhileWorking, canSwitchWhileWorking } from "../shared/working-thread.ts";

const bot = { id: "bot", threadId: "chat", autoApprove: true };

it("exposes a preparing writer to switch and delete without taking the read-only room lane", async () => {
  const held = Promise.withResolvers();
  const { write, writer } = chatWriters({});
  const routes = createBotChatRoutes({ privateWriter: writer });
  const lanes = createRoomLanes();
  const done = write(bot, { snapshot: () => ({ bots: [{ busy: false }] }) }, () => held.promise);
  const working = routes.workingTask({ ...bot, threadId: "viewed" });
  expect(working).toBe("chat");
  expect(canSwitchWhileWorking("other", working)).toBe(false);
  expect(canDeleteWhileWorking("chat", working)).toBe(false);
  expect(lanes.claim(bot.id, "room")).toBe(true);
  expect(writer(bot.id)).toBe("chat");
  held.resolve();
  await done;
  expect(writer(bot.id)).toBeUndefined();
});

it("lets a registered peer request another turn but never queues a busy reader", async () => {
  const askBotAndWait = vi.fn();
  const bots = [bot, { id: "sender", name: "Sender", busy: true }];
  const routes = createInternalRoutes({
    store: { bots, bot: id => bots.find(row => row.id === id) },
    connectorThread: (id, thread) => id === bot.id && thread === bot.threadId,
    askBotAndWait, readOnlyTurn: () => false,
  });
  const rootId = rootForStart(bot.threadId, { kind: "human", messageKey: "question" });
  turnRegistry.start("peer", { botId: bot.id, threadId: bot.threadId, depth: 1, owner: "peer", rootId });
  try {
    const req = Readable.from([Buffer.from(JSON.stringify({
      fromBotId: bot.id, fromThreadId: bot.threadId, toBotId: "sender", message: "Follow up", reader: true,
    }))]);
    const res = { writeHead: vi.fn(), end: vi.fn() };
    await routes.askBot(req, res);
    expect(JSON.parse(res.end.mock.calls[0][0])).toEqual({ busy: true });
    expect(askBotAndWait).not.toHaveBeenCalled();
  } finally { turnRegistry.settle("peer"); }
});

async function toolsFixture() {
  const echo = { command: process.execPath, args: ["-e", "process.stdin.pipe(process.stdout)"] };
  let shared = false;
  const integrations = vi.fn(() => ({ agents: echo, terminal: shared ? echo : null }));
  const tools = await openTools(integrations);
  const socket = (key, input = "hello") => {
    const client = createConnection(tools.mcpServers[key].transport.args[2]);
    client.write(JSON.stringify(["native", key]) + "\n" + input);
    return client;
  };
  tools.bind("native", bot.id, bot.threadId, 0);
  return { tools, socket, integrations, share: enabled => { shared = enabled; } };
}

it("revokes a shared terminal and lists no terminal tools while sharing is off", async () => {
  const { tools, socket, share } = await toolsFixture();
  async function expectEmpty() {
    const client = socket("terminal", JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list" }) + "\n");
    try {
      const [reply] = await once(client, "data");
      expect(JSON.parse(reply.toString())).toMatchObject({ id: 7, result: { tools: [] } });
    } finally { client.destroy(); }
  }
  try {
    await expectEmpty();
    share(true);
    const live = socket("terminal");
    await once(live, "data");
    share(false);
    const closed = once(live, "close");
    tools.refresh(bot.id);
    await closed;
    await expectEmpty();
  } finally { tools.close(); }
});

it("opens the existing agents proxy at the incoming peer depth and retires the owner proxy", async () => {
  const { tools, socket, integrations } = await toolsFixture();
  try {
    const owner = socket("agents");
    await once(owner, "data");
    const closed = once(owner, "close");
    tools.bind("native", bot.id, bot.threadId, 1);
    await once(socket("agents"), "data");
    expect(integrations).toHaveBeenLastCalledWith(bot.id, bot.threadId, 1);
    await closed;
  } finally { tools.close(); }
});

function session(unanswered = vi.fn()) {
  const stream = { emit: vi.fn(), connected: () => false };
  const starts = threadStarts(bot, { started: vi.fn(), settled: vi.fn(), unanswered }, stream);
  const send = vi.fn(async () => ({}));
  const chat = { snapshot: () => ({ bots: [{ ...bot, trialMessage: "turn" }] }), send, stop: vi.fn() };
  const submit = source => starts.send(chat, { sendId: "turn", text: "hello" }, "desktop", source);
  const emit = (type, page) => starts.emit({ kind: "runtime", event: { type, turnId: "turn", requestId: "r" } }, page);
  return { starts, stream, submit, emit, chat };
}

it("stops a peer request with no owner listener, including when the last page closes", async () => {
  for (const connected of [false, true]) {
    const unanswered = vi.fn();
    const { submit, emit, starts, stream } = session(unanswered);
    stream.connected = () => connected;
    await submit({ commsDepth: 1 });
    emit("turn.started");
    emit("request.opened", "internal");
    if (connected) {
      expect(unanswered).not.toHaveBeenCalled();
      stream.connected = () => false;
      starts.checkPeer();
    }
    await Promise.resolve();
    expect(unanswered).toHaveBeenCalledExactlyOnceWith("chat", "turn");
  }
});

it("keeps a pending peer's hop depth without reducing Auto access", async () => {
  const { submit, starts } = session();
  await submit({ commsDepth: 1 });
  expect(starts.rights("next", bot)).toEqual({ depth: 1, runtimeMode: "full-access" });
});

it.each([["owner", undefined], ["routine", { automationSource: "routine" }], ["wake", { unattended: true }],
  ["helper", { cardContinuation: true }], ["peer", { commsDepth: 1, peerSender: { name: "Helper" } }],
  ["working teammate", { guest: true }]])("uses the highest advertised mode for %s", async (_, source) => {
  const { starts, submit } = session();
  await submit(source);
  const modes = ["full-access", "auto", "auto-accept-edits", "approval-required"];
  expect(starts.rights("turn", bot).runtimeMode).toBe("full-access");
  for (const [index, mode] of modes.entries()) {
    expect(starts.rights("turn", bot, modes.slice(index).reverse()).runtimeMode).toBe(mode);
  }
});

it.each([["limited teammate", { guest: true, readOnly: true }], ["borrowed web reader", { webReader: true }]])(
  "limits the entire queue until the %s leaves", async (_, source) => {
    const { starts, submit, emit } = session();
    await submit(source);
    expect(starts.rights("next", bot).runtimeMode).toBe("approval-required");
    emit("turn.started");
    expect(starts.rights("next", bot).runtimeMode).toBe("approval-required");
    emit("turn.completed");
    expect(starts.rights("next", bot).runtimeMode).toBe("full-access");
  });

it("reads the saved Ask setting at dispatch even for a queued Auto message", async () => {
  const { starts, submit } = session();
  await submit({ unattended: true });
  expect(starts.rights("turn", { ...bot, autoApprove: false }).runtimeMode).toBe("approval-required");
});

it("broadcasts decisions to owner pages and retains the original native requester for replay", async () => {
  const { starts, stream, submit, emit } = session();
  await submit();
  emit("turn.started");
  emit("request.opened", "desktop");
  expect(stream.emit.mock.calls.at(-1)?.[1]).toBeUndefined();
  expect(starts.requester("phone")).toBe("desktop");
  emit("request.resolved", "desktop");
  emit("turn.completed");
  expect(starts.requester("phone")).toBe("phone");
});

it("keeps pending service cards during import and interruption recovery but dismisses stale native requests", () => {
  const store = history(mkdtempSync(join(tmpdir(), "chat-cards-")));
  const cards = [{ routineRequest: { operation: { action: "delete", id: "sample" } } }, { tool: "ask_bot" }, { tool: "delegate_bot" }, { tool: "shell" }];
  try {
    const items = cards.map((card, i) => ({ id: String(i), at: i, kind: "options", role: "bot",
      card: { ...card, requestId: "request" + i } }));
    const expected = [false, false, false, true];
    expect(store.recover(() => items).map(row => !!row.card?.dismissed)).toEqual(expected);
    store.record({ kind: "runtime", event: { type: "turn.started" } });
    expect(store.recover().slice(0, 4).map(row => !!row.card?.dismissed)).toEqual(expected);
  } finally { store.close(); }
});
