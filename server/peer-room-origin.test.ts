import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as roots from "./comms-root.ts";
import { DATA_DIR } from "./config.ts";
import { _loadPending, _resetPending, drainDelegations } from "./delegations.ts";
import { createInternalRoutes } from "./internal-routes.ts";
import { Store } from "./store.ts";
import { turnRegistry } from "./turn-registry.ts";
import { removeTestData } from "./testing/test-home.ts";

let store: Store;
let from: ReturnType<Store["createBot"]>;
let target: ReturnType<Store["createBot"]>;
const bus = () => ({ store, broadcast: () => {} });
const flush = () => new Promise((resolve) => setImmediate(resolve));

beforeEach(() => {
  removeTestData(DATA_DIR);
  _resetPending();
  roots._resetCommsRoots();
  store = new Store(() => ({ instanceId: "claude", model: "fake" }));
  from = store.createBot();
  target = store.createBot();
  turnRegistry.start("turn", { botId: from.id, threadId: from.threadId, owner: "user", depth: 0, rootId: roots.rootForStart(from.threadId, { kind: "human", messageKey: "send-1" }) });
});
afterEach(() => turnRegistry.settle("turn"));

async function call(method: "askBot" | "delegateBot", roomTurn: boolean) {
  const askBotAndWait = vi.fn(async (..._args: unknown[]) => {
    const peer = _args[4] as { reservation?: roots.Reservation };
    if (peer.reservation) roots.commit(peer.reservation);
    return { replied: true, text: "done" };
  });
  const roomOrigin = vi.fn(() => roomTurn);
  const route = createInternalRoutes({ readOnlyTurn: () => false, store, commsBus: bus(), approvalBus: bus(), MAX_COMMS_DEPTH: 1,
    MAX_WORKSPACE_BOTS: 100, checkedMemberIds: (memberIds: string[]) => ({ ok: true, memberIds }),
    connectorThread: (botId: string, threadId: string) => store.conversationForBot(botId, threadId),
    delegationWatch: new Map(), askBotAndWait, roomOrigin,
  } as unknown as Parameters<typeof createInternalRoutes>[0]);
  let body = "";
  const res = { writeHead() {}, getHeader() {}, setHeader() {}, end(value: string) { body = value; } } as unknown as ServerResponse;
  const req = new EventEmitter() as IncomingMessage;
  const pending = route[method](req, res);
  req.emit("data", JSON.stringify({ fromBotId: from.id, fromThreadId: from.threadId, toBotId: target.id, message: "fill in my sheet" }));
  req.emit("end");
  await pending;
  expect(roomOrigin).toHaveBeenCalledWith(from.id, from.threadId, "turn");
  return { answer: JSON.parse(body) as { taskId?: string; error?: string }, askBotAndWait };
}

async function drained() {
  const run = vi.fn((..._args: unknown[]) => {
    const reservation = _args[9] as roots.Reservation | undefined;
    if (reservation) roots.commit(reservation);
  });
  drainDelegations(bus(), bus(), from.threadId, run);
  await flush();
  return run;
}

describe("a peer turn a room teammate started stays the teammate's", () => {
  it.each([true, false])("immediate ask carries room origin %s", async (roomTurn) => {
    const { askBotAndWait } = await call("askBot", roomTurn);
    expect((askBotAndWait.mock.calls[0]![4] as { roomOrigin?: boolean }).roomOrigin).toBe(roomTurn ? true : undefined);
  });

  it.each(["askBot", "delegateBot"] as const)("queued %s carries it to the turn that runs later, across a restart", async (method) => {
    store.bot(target.id)!.busy = true;
    const { answer } = await call(method, true);
    expect(answer.taskId).toBeDefined();
    _resetPending();
    _loadPending();
    store.bot(target.id)!.busy = false;
    const run = await drained();
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]![10]).toBe(true);
  });

  it("a queued ask from the owner's own turn stays the owner's", async () => {
    store.bot(target.id)!.busy = true;
    await call("askBot", false);
    store.bot(target.id)!.busy = false;
    const run = await drained();
    expect(run.mock.calls[0]![10]).toBeUndefined();
  });
});
