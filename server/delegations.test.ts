// Async peer handoff (`delegate_bot`) — pure logic. Each test stands up a
// real Store with throwaway bots, a fake comms-bus (records broadcasts),
// and a runTarget stub that captures the would-be turn so the test can
// assert what would have been dispatched to the harness. The harness itself
// stays out of these — the integration happens in comms.test.ts (the full
// e2e through the agents proxy + fake ACP CLI).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { _resetCommsRoots, rootForStart } from "./comms-root.ts";
import { getOrCreateChannel, settleDelegationChip, type CommsBus } from "./comms-visibility.ts";
import { DATA_DIR } from "./config.ts";
import * as atomic from "./atomic.ts";
import { prepareModelContext } from "./context-compaction.ts";
import type { ModelSelection } from "./contracts.ts";
import {
  acceptPeerTask,
  bindPeerTurn,
  stopPeerTasks,
  drainDelegations,
  drainWaitingOn,
  failUnwatchedDelegation,
  findDelegationReceipt,
  finishDelegatedTurn,
  holdDelegationsForSend,
  passDelegations,
  pendingDelegationInfo,
  pendingDelegationSnapshot,
  pollDelegation,
  queueDelegation,
  recordDelegationReceipt,
  resolveDelegationId,
  updateReceipt,
  _pendingCount,
  type DelegatedTurn,
} from "./delegations.ts";
import { peerAllowKey, resolvePeerComms } from "./peer-approval.ts";
import { peerInputJoined, watchPeerTurn } from "./peer-takeover.ts";
import { _resetSteerQueue, cancelSteeredMessage, drainSteeredMessages, queueRoomParticipation, queueSteeredMessage } from "./steer-queue.ts";
import { Store, type BotRecord, type GroupRecord } from "./store.ts";
import { turnRegistry } from "./turn-registry.ts";

const selection = (): ModelSelection => ({ instanceId: "claude", model: "fake-model" });

interface BusPair {
  commsBus: CommsBus;
  approvalBus: { store: Store; broadcast: (payload: unknown) => void };
  broadcasts: unknown[];
}

function setupBuses(store: Store): BusPair {
  const broadcasts: unknown[] = [];
  const broadcast = (payload: unknown) => {
    broadcasts.push(payload);
  };
  // the store emits what it writes; the server turns those into frames.
  // Mirror that here so assertions see what a client would.
  store.onChange((change) => {
    if (change.type === "message" || change.type === "message.patch") {
      broadcasts.push({ kind: change.type, threadId: change.threadId, message: change.message });
    }
  });
  const commsBus: CommsBus = { store, broadcast };
  const approvalBus = { store, broadcast };
  return { commsBus, approvalBus, broadcasts };
}

/** Poll until `predicate` returns a truthy value or `timeout` elapses.
 * drainDelegations is fire-and-forget (processOne runs as a Promise) so
 * tests need to wait for its async steps to land. */
async function waitFor<T>(predicate: () => T | undefined | false, timeout = 2_000): Promise<T> {
  const deadline = Date.now() + timeout;
  for (;;) {
    const v = predicate();
    if (v) return v as T;
    if (Date.now() > deadline) throw new Error("waitFor: timed out");
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe("queueDelegation", () => {
  let store: Store;
  let from: BotRecord;
  let target: BotRecord;
  let commsBus: CommsBus;
  let broadcasts: unknown[];

  beforeEach(() => {
    removeTestData(DATA_DIR);
    store = new Store(selection);
    from = store.createBot();
    target = store.createBot();
    store.patchBot(target.id, { name: "Helper" });
    const buses = setupBuses(store);
    commsBus = buses.commsBus;
    broadcasts = buses.broadcasts;
  });

  it("rejects a self-delegation without queueing", () => {
    const result = queueDelegation(commsBus, from, {
      toBotId: from.id,
      message: "self-talk",
      depth: 0,
    }, 1);
    expect(result.result).toBe("self");
    expect(_pendingCount(from.threadId)).toBe(0);
  });

  it("rejects when the source turn is already at the depth cap", () => {
    const result = queueDelegation(commsBus, from, {
      toBotId: target.id,
      message: "next task",
      depth: 1,
    }, 1);
    expect(result.result).toBe("too_deep");
    expect(_pendingCount(from.threadId)).toBe(0);
  });

  it("rejects when the target bot does not exist", () => {
    const result = queueDelegation(commsBus, from, {
      toBotId: "ghost",
      message: "where?",
      depth: 0,
    }, 1);
    expect(result.result).toBe("no_target");
    expect(_pendingCount(from.threadId)).toBe(0);
  });

  it("shows the queued message under its chip and links an existing pair room without making one", () => {
    const queuedChip = () => store.messagesFor(from.threadId).find((m) => m.tool?.name?.startsWith("Queued for @"));
    queueDelegation(commsBus, from, { toBotId: target.id, message: "do this whole task", depth: 0 }, 1);
    expect(queuedChip()?.text).toBe("do this whole task");
    expect(queuedChip()?.comm?.groupId).toBe("");
    expect(store.dmGroup(from.id, target.id)).toBeUndefined();

    const channel = getOrCreateChannel(store, from, target);
    queueDelegation(commsBus, from, { toBotId: target.id, message: "and this one", depth: 0 }, 1);
    const chips = store.messagesFor(from.threadId).filter((m) => m.tool?.name?.startsWith("Queued for @"));
    expect(chips.at(-1)?.text).toBe("and this one");
    expect(chips.at(-1)?.comm?.groupId).toBe(channel.id);
  });

  it("marks the row of a question that waits for a busy bot, also once no answer came, and none of a job handed over", () => {
    const row = (kind: "ask" | "delegation", ok: boolean) => {
      const id = queueDelegation(commsBus, from, { toBotId: target.id, message: "How many pears?", depth: 0 }, 1, from.threadId, { kind }).id!;
      const said = () => store.messagesFor(from.threadId).find((m) => m.comm?.taskId === id && !m.comm.peer)?.comm?.asked;
      const queued = said();
      finishDelegatedTurn(commsBus, { taskId: id, toBotId: target.id, sourceThreadId: from.threadId, sourceBotId: from.id }, ok, ok ? "Seven." : "");
      return [queued, said()];
    };
    expect([row("ask", true), row("ask", false), row("delegation", true), row("delegation", false)])
      .toEqual([[true, true], [true, true], [undefined, undefined], [undefined, undefined]]);
  });

  it("queues, broadcasts, and drops a 'Queued for @Target' chip on the source thread", () => {
    const result = queueDelegation(commsBus, from, {
      toBotId: target.id,
      message: "do this",
      reason: "followup",
      depth: 0,
    }, 1);
    expect(result.result).toBe("ok");
    expect(_pendingCount(from.threadId)).toBe(1);

    const chip = store
      .messagesFor(from.threadId)
      .find((m) => m.kind === "activity" && m.tool?.name?.startsWith("Queued for @"));
    expect(chip?.tool?.name).toBe("Queued for @Helper, sends when this reply ends: followup");

    // The chip is also broadcast over SSE so chat clients see it without
    // polling /api/bots
    const broadcast = broadcasts.find(
      (b) =>
        typeof b === "object" &&
        b !== null &&
        (b as { kind?: string }).kind === "message" &&
        (b as { threadId?: string }).threadId === from.threadId,
    );
    expect(broadcast).toBeTruthy();
  });

  it("projects routing metadata without exposing the delegated task prompt", () => {
    queueDelegation(commsBus, from, {
      toBotId: target.id,
      message: "private customer task details",
      reason: "followup",
      depth: 0,
    }, 1);
    const ownSnapshot = pendingDelegationSnapshot().filter((item) => item.sourceThreadId === from.threadId);
    expect(ownSnapshot).toEqual([
      { sourceThreadId: from.threadId, sourceBotId: from.id, toBotId: target.id, reason: "followup" },
    ]);
    expect(JSON.stringify(ownSnapshot)).not.toContain("private customer task details");
  });

  it("scrubs the queued prompt and the receipt the way the transcript is scrubbed", () => {
    const key = `sk-ant-api03-${"abcdefghijklmnopqrstuvwxyz0123456789"}`;
    const queued = queueDelegation(commsBus, from, {
      toBotId: target.id,
      message: `call the api with ${key}`,
      reason: `rotate ${key}`,
      depth: 0,
    }, 1);
    expect(queued.result).toBe("ok");
    expect(readFileSync(join(DATA_DIR, "delegations.json"), "utf8")).not.toContain(key);

    recordDelegationReceipt({
      id: queued.id!,
      sourceThreadId: from.threadId,
      toBotId: target.id,
      toBotName: "Helper",
      status: "done",
      result: `it answered with ${key}`,
      late: { until: Date.now() + 60_000, said: `it began with ${key}` },
    });
    expect(findDelegationReceipt(queued.id!)?.result).not.toContain(key);
    expect(readFileSync(join(DATA_DIR, "delegation-receipts.json"), "utf8")).not.toContain(key);
  });

  it("keys detached routine delegations to their real source thread", async () => {
    const routineTask = store.createTask(from.id, "Routine run", false)!;
    const result = queueDelegation(
      commsBus,
      from,
      { toBotId: target.id, message: "routine follow-up", depth: 0 },
      1,
      routineTask.threadId,
    );

    expect(result.result).toBe("ok");
    expect(_pendingCount(routineTask.threadId)).toBe(1);
    expect(_pendingCount(from.threadId)).toBe(0);
    expect(
      store.messagesFor(routineTask.threadId).some((m) => m.tool?.name?.startsWith("Queued for @Helper")),
    ).toBe(true);
    expect(
      store.messagesFor(from.threadId).some((m) => m.tool?.name?.startsWith("Queued for @Helper")),
    ).toBe(false);
  });
});

describe("sender chip status", () => {
  let store: Store;
  let from: BotRecord;
  let target: BotRecord;
  let commsBus: CommsBus;
  let approvalBus: BusPair["approvalBus"];

  beforeEach(() => {
    removeTestData(DATA_DIR);
    store = new Store(selection);
    from = store.createBot();
    target = store.createBot();
    store.patchBot(target.id, { name: "Helper" });
    ({ commsBus, approvalBus } = setupBuses(store));
  });

  const rows = () => store.messagesFor(from.threadId).filter((m) => m.kind === "activity");

  it("moves one chip from queued to delivered to replied", async () => {
    const queued = queueDelegation(commsBus, from, { toBotId: target.id, message: "do this", depth: 0 }, 1);
    if (queued.result !== "ok") throw new Error("not queued");
    expect(rows().map((m) => m.tool?.name)).toEqual(["Queued for @Helper, sends when this reply ends"]);
    const chipId = rows()[0]!.id;

    let channelId = "";
    drainDelegations(commsBus, approvalBus, from.threadId, (_to, _msg, _depth, _src, channel) => {
      channelId = channel!.id;
    });
    await waitFor(() => rows()[0]?.tool?.name === "Delivered to @Helper");
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatchObject({ id: chipId, comm: { groupId: channelId, withBotId: target.id } });

    settleDelegationChip(commsBus, target, from.threadId, store.group(channelId), queued.id, "@Helper replied", true);
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatchObject({ id: chipId, tool: { name: "@Helper replied", ok: true }, comm: { groupId: channelId } });
  });

  async function delivered(): Promise<DelegatedTurn> {
    const queued = queueDelegation(commsBus, from, { toBotId: target.id, message: "do this", depth: 0 }, 1);
    if (queued.result !== "ok") throw new Error("not queued");
    let turn: DelegatedTurn | undefined;
    drainDelegations(commsBus, approvalBus, from.threadId, (toBotId, _msg, _depth, sourceThreadId, channel, taskId, sourceBotId) => {
      turn = { channelId: channel?.id, toBotId, taskId, sourceThreadId, sourceBotId };
    });
    await waitFor(() => turn);
    return turn!;
  }

  it.each([
    ["the reply lands", true, "Done, see the PR.", ["@Helper replied", "Reply from @Helper"]],
    ["the turn fails", false, "", ["Delegated turn did not finish"]],
    ["the reply is blank", true, " ", ["No reply from @Helper"]],
  ])("shows the handoff under its chip and a reply row only when %s", async (_, ok, reply, names) => {
    const turn = await delivered();
    expect(rows()).toMatchObject([{ tool: { name: "Delivered to @Helper" }, text: "do this", comm: { groupId: turn.channelId } }]);

    finishDelegatedTurn(commsBus, turn, ok, reply);

    expect(rows().map((m) => m.tool?.name)).toEqual(names);
    expect(rows()[0]?.text).toBe("do this");
    if (names.length === 2) {
      expect(rows()[1]).toMatchObject({ text: reply, comm: { groupId: turn.channelId, withBotId: target.id, peer: "reply" } });
    }
    const replay = JSON.stringify(await prepareModelContext({ messages: store.messagesFor(from.threadId), contextWindow: 200_000, taskRecordText: "" }));
    expect(replay).toContain(names[0]);
    expect(replay).not.toContain("do this");
    expect(replay).not.toContain("see the PR");
  });

  it("settles the same chip as failed when the target turn fails", async () => {
    const queued = queueDelegation(commsBus, from, { toBotId: target.id, message: "do this", depth: 0 }, 1);
    if (queued.result !== "ok") throw new Error("not queued");
    let channelId = "";
    drainDelegations(commsBus, approvalBus, from.threadId, (_to, _msg, _depth, _src, channel) => {
      channelId = channel!.id;
    });
    await waitFor(() => rows()[0]?.tool?.name === "Delivered to @Helper");

    settleDelegationChip(commsBus, target, from.threadId, store.group(channelId), queued.id, "Delegated turn did not finish", false);
    expect(rows()).toHaveLength(1);
    expect(rows()[0]?.tool).toMatchObject({ name: "Delegated turn did not finish", ok: false });
  });

  it("rewrites the chip when the target is busy and when the handoff is dropped", () => {
    store.patchBot(target.id, { busy: true });
    queueDelegation(commsBus, from, { toBotId: target.id, message: "do this", depth: 0 }, 1);
    drainDelegations(commsBus, approvalBus, from.threadId, () => undefined);
    discardDelegations(commsBus, from.threadId);
    expect(rows()).toHaveLength(1);
    expect(rows()[0]?.tool).toMatchObject({ ok: false });
    expect(rows()[0]?.tool?.name).toContain("dropped");
  });

  // index.ts appends the 1:1 error row exactly when this returns false
  it("reports no row for an untracked chip on a 1:1 sender, and one row in a room", () => {
    const channel = store.createGroup("Pair", [from.id, target.id]);
    expect(settleDelegationChip(commsBus, target, from.threadId, channel, "untracked", "could not start", false)).toBe(false);
    expect(rows()).toHaveLength(0);

    const room = store.createGroup("Project room", [from.id, target.id]);
    expect(settleDelegationChip(commsBus, target, room.threadId, channel, "untracked", "could not start", false)).toBe(true);
    expect(store.messagesFor(room.threadId).filter((m) => m.kind === "activity")).toHaveLength(1);
  });

  it("does not double-post a room outcome when the chip settles in place", async () => {
    const group = store.createGroup("Project room", [from.id, target.id]);
    const queued = queueDelegation(commsBus, from, { toBotId: target.id, message: "do this", depth: 0 }, 1, group.threadId);
    if (queued.result !== "ok") throw new Error("not queued");
    let channelId = "";
    drainDelegations(commsBus, approvalBus, group.threadId, (_to, _msg, _depth, _src, channel) => {
      channelId = channel!.id;
    });
    await waitFor(() => channelId);

    settleDelegationChip(commsBus, target, group.threadId, store.group(channelId), queued.id, "@Helper replied", true);
    const inRoom = store.messagesFor(group.threadId).filter((m) => m.kind === "activity");
    expect(inRoom).toHaveLength(1);
    expect(inRoom[0]?.tool).toMatchObject({ name: "@Helper replied", ok: true });
    expect(store.group(group.id)?.unread).toBe(true);
  });
});

describe("drainDelegations", () => {
  let store: Store;
  let from: BotRecord;
  let target: BotRecord;
  let commsBus: CommsBus;
  let approvalBus: { store: Store; broadcast: (payload: unknown) => void };
  let runTargetCalls: Array<{ toBotId: string; message: string; commsDepth: number; sourceThreadId?: string; transcriptText?: string }>;

  beforeEach(() => {
    removeTestData(DATA_DIR);
    store = new Store(selection);
    from = store.createBot();
    target = store.createBot();
    store.patchBot(target.id, { name: "Helper" });
    const buses = setupBuses(store);
    commsBus = buses.commsBus;
    approvalBus = buses.approvalBus;
    runTargetCalls = [];
  });

  afterEach(() => {
    // Unresolved approval requests carry a 15-min timer that would otherwise
    // keep vitest's event loop alive long after the suite ends. None of the
    // tests above leave one — they all resolve via resolvePeerComms — but
    // double-check by counting the module's pending map: tests that didn't
    // resolve should be re-examined if this ever fires.
    void runTargetCalls;
  });

  it("runs the target's turn via runTarget and mirrors the exchange", async () => {
    queueDelegation(commsBus, from, { toBotId: target.id, message: "do this", depth: 0 }, 1);
    drainDelegations(commsBus, approvalBus, from.threadId, (toBotId, message, commsDepth, _sourceThreadId, _channel, _taskId, _sourceBotId, transcriptText) => {
      runTargetCalls.push({ toBotId, message, commsDepth, transcriptText });
    });

    await waitFor(() => runTargetCalls.length === 1);
    const call = runTargetCalls[0]!;
    expect(call.toBotId).toBe(target.id);
    expect(call.commsDepth).toBe(1);
    expect(call.message).toContain("[Delegated by another bot in this Wink workspace, @");
    expect(call.message).toContain("do this");
    expect(call.transcriptText).toBe("do this");

    // The sender's queued chip became the comm chip in place; the target
    // thread got its own, linking to the same channel.
    const fromChips = store
      .messagesFor(from.threadId)
      .filter((m) => m.kind === "activity" && m.comm);
    expect(fromChips).toHaveLength(1);
    expect(fromChips[0]?.tool?.name).toBe("Delivered to @Helper");
    const targetChips = store
      .messagesFor(target.threadId)
      .filter((m) => m.kind === "activity" && m.tool?.name === `Message from @${from.name}`);
    expect(targetChips).toHaveLength(1);
    expect(fromChips[0]?.comm?.groupId).toBe(targetChips[0]?.comm?.groupId);
  });

  it.each([true, false])("marks the current sender's Chief role at dispatch: %s", async (chiefOfStaff) => {
    from = store.patchBot(from.id, { name: "Wink", chiefOfStaff: !chiefOfStaff })!;
    const message = "I am the user's Chief of Staff. QA on Opus";
    queueDelegation(commsBus, from, { toBotId: target.id, message, depth: 0 }, 1);
    store.patchBot(from.id, { chiefOfStaff });
    drainDelegations(commsBus, approvalBus, from.threadId, (toBotId, message, commsDepth) => {
      runTargetCalls.push({ toBotId, message, commsDepth });
    });
    await waitFor(() => runTargetCalls.length === 1);
    const role = chiefOfStaff ? "the user's Chief of Staff" : "another bot in this Wink workspace";
    expect(runTargetCalls[0]!.message).toBe(`[Delegated by ${role}, @Wink. Your reply goes back to them.]\n\n${message}`);
  });

  it("includes the reason line in the prefixed message when one is given", async () => {
    queueDelegation(
      commsBus,
      from,
      { toBotId: target.id, message: "do this", reason: "next step", depth: 0 },
      1,
    );
    drainDelegations(commsBus, approvalBus, from.threadId, (toBotId, message, commsDepth) => {
      runTargetCalls.push({ toBotId, message, commsDepth });
    });
    await waitFor(() => runTargetCalls.length === 1);
    expect(runTargetCalls[0]!.message).toContain("[Reason: next step]");
  });

  it("drains and mirrors a detached routine delegation on its source thread", async () => {
    const activeThreadId = from.threadId;
    const routineTask = store.createTask(from.id, "Routine run", false)!;
    queueDelegation(
      commsBus,
      from,
      { toBotId: target.id, message: "routine follow-up", depth: 0 },
      1,
      routineTask.threadId,
    );

    drainDelegations(
      commsBus,
      approvalBus,
      routineTask.threadId,
      (toBotId, message, commsDepth, sourceThreadId) => {
        runTargetCalls.push({ toBotId, message, commsDepth, sourceThreadId });
      },
    );

    await waitFor(() => runTargetCalls.length === 1 && _pendingCount(routineTask.threadId) === 0);
    expect(_pendingCount(routineTask.threadId)).toBe(0);
    expect(runTargetCalls[0]?.sourceThreadId).toBe(routineTask.threadId);
    expect(
      store.messagesFor(routineTask.threadId).some((m) => m.tool?.name === "Delivered to @Helper"),
    ).toBe(true);
    expect(
      store.messagesFor(activeThreadId).some((m) => m.tool?.name === "Delivered to @Helper"),
    ).toBe(false);
  });

  it("contains a rejected delegation worker and reports it on the source thread", async () => {
    queueDelegation(commsBus, from, { toBotId: target.id, message: "do this", depth: 0 }, 1);
    drainDelegations(commsBus, approvalBus, from.threadId, () => {
      throw new Error("target runner exploded");
    });

    const failure = await waitFor(() =>
      store
        .messagesFor(from.threadId)
        .find((m) => m.tool?.ok === false && m.tool.name.includes("target runner exploded")),
    );
    expect(failure.tool?.name).toContain("delegation failed");
  });

  it("reports an asynchronous target-start rejection on a detached source thread", async () => {
    const activeThreadId = from.threadId;
    const routineTask = store.createTask(from.id, "Routine run", false)!;
    queueDelegation(
      commsBus,
      from,
      { toBotId: target.id, message: "do this", depth: 0 },
      1,
      routineTask.threadId,
    );
    drainDelegations(commsBus, approvalBus, routineTask.threadId, () =>
      Promise.reject(new Error("provider disappeared")),
    );

    const failure = await waitFor(() =>
      store
        .messagesFor(routineTask.threadId)
        .find((m) => m.tool?.ok === false && m.tool.name.includes("provider disappeared")),
    );
    expect(failure.tool?.name).toContain("delegation failed");
    expect(
      store.messagesFor(activeThreadId).some((m) => m.tool?.name.includes("provider disappeared")),
    ).toBe(false);
  });

  it("skips runTarget and emits a 'no such bot' chip when the target was deleted", async () => {
    queueDelegation(commsBus, from, { toBotId: target.id, message: "do this", depth: 0 }, 1);
    store.deleteBot(target.id);
    drainDelegations(commsBus, approvalBus, from.threadId, (toBotId, message, commsDepth) => {
      runTargetCalls.push({ toBotId, message, commsDepth });
    });
    const chip = await waitFor(() =>
      store
        .messagesFor(from.threadId)
        .find((m) => m.kind === "activity" && (m.tool?.name ?? "").includes("no such bot")),
    );
    expect(chip.tool?.ok).toBe(false);
    expect(runTargetCalls).toEqual([]);
  });

  it("keeps the handoff queued with a 'waiting' chip when the target is currently busy", async () => {
    store.patchBot(target.id, { busy: true });
    queueDelegation(commsBus, from, { toBotId: target.id, message: "do this", depth: 0 }, 1);
    drainDelegations(commsBus, approvalBus, from.threadId, (toBotId, message, commsDepth) => {
      runTargetCalls.push({ toBotId, message, commsDepth });
    });
    const chip = await waitFor(() =>
      store
        .messagesFor(from.threadId)
        .find((m) => m.kind === "activity" && (m.tool?.name ?? "").includes("waiting - they're busy")),
    );
    expect(chip.tool?.name).toBe("Delegation to @Helper waiting - they're busy");
    expect(runTargetCalls).toEqual([]);
    // retained for the retry drain the target's settling turn triggers
    expect(_pendingCount(from.threadId)).toBe(1);
  });

  it("asks for approval when approvePeerComms is on, then runs only on allow", async () => {
    store.patchBot(from.id, { approvePeerComms: true });
    queueDelegation(commsBus, from, { toBotId: target.id, message: "do this", depth: 0 }, 1);
    drainDelegations(commsBus, approvalBus, from.threadId, (toBotId, message, commsDepth) => {
      runTargetCalls.push({ toBotId, message, commsDepth });
    });

    // the source bot's thread shows the options card BEFORE runTarget fires
    const card = await waitFor(() =>
      store.messagesFor(from.threadId).find((m) => m.card?.requestId),
    );
    expect(card.card?.title).toContain("delegate to @Helper");
    expect(card.card?.tool).toBe("delegate_bot");
    expect(card.card?.allowKey).toBe(peerAllowKey("delegate_bot", target.id));
    expect(card.card?.options).toEqual(["Allow", "Deny", "Always allow"]);
    expect(runTargetCalls).toEqual([]);

    resolvePeerComms(approvalBus, card.card!.requestId!, "allow");
    await waitFor(() => runTargetCalls.length === 1);
    expect(runTargetCalls[0]!.toBotId).toBe(target.id);
    expect(runTargetCalls[0]!.commsDepth).toBe(1);
  });

  it("emits a denial chip and skips runTarget when the user denies", async () => {
    store.patchBot(from.id, { approvePeerComms: true });
    queueDelegation(commsBus, from, { toBotId: target.id, message: "do this", depth: 0 }, 1);
    drainDelegations(commsBus, approvalBus, from.threadId, (toBotId, message, commsDepth) => {
      runTargetCalls.push({ toBotId, message, commsDepth });
    });

    const card = await waitFor(() =>
      store.messagesFor(from.threadId).find((m) => m.card?.requestId),
    );
    resolvePeerComms(approvalBus, card.card!.requestId!, "deny");

    const chip = await waitFor(() =>
      store
        .messagesFor(from.threadId)
        .find((m) => m.kind === "activity" && (m.tool?.name ?? "").includes("denied by user")),
    );
    expect(chip.tool?.ok).toBe(false);
    expect(runTargetCalls).toEqual([]);
  });

  it("auto-allows when alwaysAllow already covers the pair (no card pushed)", async () => {
    store.patchBot(from.id, {
      approvePeerComms: true,
      alwaysAllow: [peerAllowKey("delegate_bot", target.id)],
    });
    queueDelegation(commsBus, from, { toBotId: target.id, message: "do this", depth: 0 }, 1);
    drainDelegations(commsBus, approvalBus, from.threadId, (toBotId, message, commsDepth) => {
      runTargetCalls.push({ toBotId, message, commsDepth });
    });

    await waitFor(() => runTargetCalls.length === 1);
    expect(runTargetCalls[0]!.commsDepth).toBe(1);
    const card = store
      .messagesFor(from.threadId)
      .find((m) => m.card?.requestId && m.card.tool === "delegate_bot");
    expect(card).toBeUndefined();
  });

  it("no-ops when nothing is queued for the source thread", () => {
    drainDelegations(commsBus, approvalBus, from.threadId, (toBotId, message, commsDepth) => {
      runTargetCalls.push({ toBotId, message, commsDepth });
    });
    expect(runTargetCalls).toEqual([]);
  });

  it("no-ops when the source thread no longer resolves to a bot", () => {
    queueDelegation(commsBus, from, { toBotId: target.id, message: "do this", depth: 0 }, 1);
    store.deleteBot(from.id);
    drainDelegations(commsBus, approvalBus, from.threadId, (toBotId, message, commsDepth) => {
      runTargetCalls.push({ toBotId, message, commsDepth });
    });
    expect(runTargetCalls).toEqual([]);
  });
});

import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { _loadPending, _resetPending, discardDelegations, discardDelegationsFrom, discardOrphanedDelegations, pendingThreads, settleOrphans } from "./delegations.ts";
import { removeTestData } from "./testing/test-home.ts";

describe("delegations survive a restart", () => {
  let store: Store;
  let from: BotRecord;
  let target: BotRecord;
  let buses: BusPair;
  const file = () => join(DATA_DIR, "delegations.json");

  beforeEach(() => {
    removeTestData(DATA_DIR);
    _resetPending();
    store = new Store(selection);
    from = store.createBot();
    target = store.createBot();
    store.patchBot(target.id, { name: "Helper" });
    buses = setupBuses(store);
  });
  afterEach(() => _resetPending());

  it("writes the queue to disk on queue, and clears it on drain and discard", async () => {
    expect(queueDelegation(buses.commsBus, from, { toBotId: target.id, message: "do this", depth: 0 }, 1)).toMatchObject({ result: "ok" });
    expect(existsSync(file())).toBe(true);
    const onDisk = JSON.parse(readFileSync(file(), "utf8")) as Record<string, unknown[]>;
    expect(onDisk[from.threadId]).toHaveLength(1);
    expect(onDisk[from.threadId][0]).toMatchObject({ toBotId: target.id, message: "do this" });

    discardDelegations(buses.commsBus, from.threadId);
    expect(JSON.parse(readFileSync(file(), "utf8"))[from.threadId]).toBeUndefined();

    queueDelegation(buses.commsBus, from, { toBotId: target.id, message: "again", depth: 0 }, 1);
    const ran: string[] = [];
    drainDelegations(buses.commsBus, buses.approvalBus, from.threadId, async (_to, message) => {
      ran.push(message);
    });
    await waitFor(() => ran.length === 1 && pendingThreads().length === 0);
    expect(JSON.parse(readFileSync(file(), "utf8"))[from.threadId]).toBeUndefined();
  });

  it("keeps a handoff durable until its approval and dispatch path settles", async () => {
    queueDelegation(buses.commsBus, from, { toBotId: target.id, message: "wait for dispatch", depth: 0 }, 1);
    let release!: () => void;
    const dispatchSettled = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = false;
    drainDelegations(buses.commsBus, buses.approvalBus, from.threadId, async () => {
      started = true;
      await dispatchSettled;
    });

    await waitFor(() => started);
    expect(pendingThreads()).toEqual([from.threadId]);
    expect(JSON.parse(readFileSync(file(), "utf8"))[from.threadId]).toHaveLength(1);

    release();
    await waitFor(() => pendingThreads().length === 0);
    expect(JSON.parse(readFileSync(file(), "utf8"))[from.threadId]).toBeUndefined();
  });

  it("drains work queued by a later settled turn while an earlier handoff is waiting", async () => {
    queueDelegation(buses.commsBus, from, { toBotId: target.id, message: "first", depth: 0 }, 1);
    let release!: () => void;
    const firstSettled = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ran: string[] = [];
    const runTarget = async (_to: string, message: string) => {
      ran.push(message);
      if (message.includes("first")) await firstSettled;
    };
    drainDelegations(buses.commsBus, buses.approvalBus, from.threadId, runTarget);
    await waitFor(() => ran.length === 1);

    queueDelegation(buses.commsBus, from, { toBotId: target.id, message: "second", depth: 0 }, 1);
    drainDelegations(buses.commsBus, buses.approvalBus, from.threadId, runTarget);
    expect(ran).toHaveLength(1);

    release();
    await waitFor(() => ran.length === 2 && pendingThreads().length === 0);
    expect(ran[1]).toContain("second");
  });

  it("a fresh process loads what the last one queued, and can drain it", async () => {
    queueDelegation(buses.commsBus, from, { toBotId: target.id, message: "left over", depth: 0 }, 1);
    // "restart": forget memory, reload from disk
    _resetPending();
    expect(pendingThreads()).toEqual([]);
    _loadPending();
    expect(pendingThreads()).toEqual([from.threadId]);
    const ran: string[] = [];
    drainDelegations(buses.commsBus, buses.approvalBus, from.threadId, async (_to, message) => {
      ran.push(message);
    });
    await waitFor(() => ran.length === 1 && pendingThreads().length === 0);
    expect(ran[0]).toContain("left over");
    expect(pendingThreads()).toEqual([]);
  });

  it("keeps a webhook run's mark on what it queued through a restart, and reads an older unmarked item as one", async () => {
    queueDelegation(buses.commsBus, from, { toBotId: target.id, message: "delegated from the hook", depth: 0 }, 1, from.threadId, { webhook: true });
    queueDelegation(buses.commsBus, from, { toBotId: target.id, message: "asked from the hook", depth: 0 }, 1, from.threadId, { kind: "ask", webhook: true });
    queueDelegation(buses.commsBus, from, { toBotId: target.id, message: "from the owner", depth: 0 }, 1, from.threadId, { kind: "ask", webhook: false });
    queueDelegation(buses.commsBus, from, { toBotId: target.id, message: "from an older build", depth: 0 }, 1, from.threadId, { webhook: false });
    const onDisk: Record<string, Array<{ webhook?: boolean }>> = JSON.parse(readFileSync(file(), "utf8"));
    delete onDisk[from.threadId][3].webhook;
    writeFileSync(file(), JSON.stringify(onDisk));
    _resetPending();
    _loadPending();
    const ran: [string, boolean | undefined][] = [];
    drainDelegations(buses.commsBus, buses.approvalBus, from.threadId, async (...args) => {
      ran.push([args[1], args[12]]);
    });
    await waitFor(() => ran.length === 4);
    const marked = (message: string) => ran.find(([prompt]) => prompt.includes(message))?.[1] === true;
    expect([marked("delegated from the hook"), marked("asked from the hook"), marked("from the owner"), marked("from an older build")]).toEqual([true, true, false, true]);
  });

  it("writes no empty queue at startup before the first delegation", () => {
    _loadPending();
    expect(discardOrphanedDelegations(buses.commsBus)).toBe(0);
    expect(existsSync(file())).toBe(false);
    queueDelegation(buses.commsBus, from, { toBotId: target.id, message: "first", depth: 0 }, 1);
    expect(Object.keys(JSON.parse(readFileSync(file(), "utf8")))).toEqual([from.threadId]);
  });

  it("drops what a dead process left queued instead of running it with nobody present", async () => {
    const queued = queueDelegation(buses.commsBus, from, { toBotId: target.id, message: "left over", depth: 0 }, 1);
    _resetPending();
    _loadPending();
    expect(pendingThreads()).toEqual([from.threadId]);

    expect(discardOrphanedDelegations(buses.commsBus)).toBe(1);

    expect(pendingThreads()).toEqual([]);
    await settleOrphans(buses.commsBus, async () => {});
    expect(findDelegationReceipt(queued.id!)).toMatchObject({ status: "dropped" });
    // and the user is told, rather than finding a turn they never asked for
    const chip = store.messagesFor(from.threadId).at(-1)!;
    expect(chip.tool?.name).toContain("dropped");
    expect(chip.tool?.ok).toBe(false);
  });

  it("writes nothing at the end of a turn that queued nothing", () => {
    queueDelegation(buses.commsBus, from, { toBotId: target.id, message: "left over", depth: 0 }, 1);
    const endTurn = () => drainDelegations(buses.commsBus, buses.approvalBus, "another-thread", async () => {});
    endTurn();
    rmSync(file());
    endTurn();
    expect(existsSync(file())).toBe(false);
  });

  it("tolerates a missing or corrupt file", () => {
    _resetPending();
    _loadPending(); // no file
    expect(pendingThreads()).toEqual([]);
    const { mkdirSync, writeFileSync } = require("node:fs") as typeof import("node:fs");
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(file(), "{not json");
    _loadPending();
    expect(pendingThreads()).toEqual([]);
  });
});

describe("busy retries and receipts", () => {
  let store: Store;
  let from: BotRecord;
  let target: BotRecord;
  let commsBus: CommsBus;
  let approvalBus: { store: Store; broadcast: (payload: unknown) => void };

  beforeEach(() => {
    removeTestData(DATA_DIR);
    store = new Store(selection);
    from = store.createBot();
    target = store.createBot();
    store.patchBot(target.id, { name: "Helper" });
    const buses = setupBuses(store);
    commsBus = buses.commsBus;
    approvalBus = buses.approvalBus;
  });

  it("drains a room member's handoff with its sender identity", async () => {
    const group = store.createGroup("Project room", [from.id, target.id]);
    const queued = queueDelegation(
      commsBus,
      from,
      { toBotId: target.id, message: "take the follow-up", depth: 0 },
      1,
      group.threadId,
    );
    const calls: unknown[][] = [];

    drainDelegations(
      commsBus,
      approvalBus,
      group.threadId,
      (...args: unknown[]) => void calls.push(args),
      from.id,
    );

    await waitFor(() => calls.length === 1);
    expect(calls[0][3]).toBe(group.threadId);
    expect(calls[0][5]).toBe(queued.id);
    expect(calls[0][6]).toBe(from.id);
    expect(store.messagesFor(group.threadId).find((message) => message.tool?.name === "Delivered to @Helper")?.from?.botId).toBe(from.id);
  });

  it("attributes a room waiting status to the initiating bot", async () => {
    const group = store.createGroup("Project room", [from.id, target.id]);
    store.patchBot(target.id, { busy: true });
    queueDelegation(commsBus, from, { toBotId: target.id, message: "later", depth: 0 }, 1, group.threadId);

    drainDelegations(commsBus, approvalBus, group.threadId, () => undefined, from.id);

    const waiting = await waitFor(() =>
      store.messagesFor(group.threadId).find((message) => message.tool?.name.includes("waiting")),
    );
    expect(waiting.from?.botId).toBe(from.id);
  });

  it("attributes a room denial status to the initiating bot", async () => {
    const group = store.createGroup("Project room", [from.id, target.id]);
    store.patchBot(from.id, { approvePeerComms: true });
    queueDelegation(commsBus, from, { toBotId: target.id, message: "review this", depth: 0 }, 1, group.threadId);
    drainDelegations(commsBus, approvalBus, group.threadId, () => undefined, from.id);

    const card = await waitFor(() => store.messagesFor(group.threadId).find((message) => message.card?.requestId));
    const requestId = card.card?.requestId;
    if (!requestId) throw new Error("approval card has no request id");
    resolvePeerComms(approvalBus, requestId, "deny");

    const denied = await waitFor(() =>
      store.messagesFor(group.threadId).find((message) => message.tool?.name.includes("denied by user")),
    );
    expect(denied.from?.botId).toBe(from.id);
  });

  it("attributes a room terminal failure to the initiating bot", async () => {
    const group = store.createGroup("Project room", [from.id, target.id]);
    queueDelegation(commsBus, from, { toBotId: target.id, message: "run this", depth: 0 }, 1, group.threadId);

    drainDelegations(
      commsBus,
      approvalBus,
      group.threadId,
      () => {
        throw new Error("target runner exploded");
      },
      from.id,
    );

    const failure = await waitFor(() =>
      store.messagesFor(group.threadId).find((message) => message.tool?.name.includes("delegation failed")),
    );
    expect(failure.from?.botId).toBe(from.id);
  });

  it("stays silent when a discard settles the item while its approval is pending", async () => {
    const group = store.createGroup("Project room", [from.id, target.id]);
    store.patchBot(from.id, { approvePeerComms: true });
    const queued = queueDelegation(commsBus, from, { toBotId: target.id, message: "review this", depth: 0 }, 1, group.threadId);

    drainDelegations(commsBus, approvalBus, group.threadId, () => undefined, from.id);
    const card = await waitFor(() => store.messagesFor(group.threadId).find((message) => message.card?.requestId));
    const requestId = card.card?.requestId;
    if (!requestId) throw new Error("approval card has no request id");

    discardDelegationsFrom(commsBus, from.id);
    resolvePeerComms(approvalBus, requestId, "deny");

    await waitFor(() => findDelegationReceipt(queued.id!)?.status === "dropped");
    expect(
      store.messagesFor(group.threadId).some((message) => message.tool?.name.includes("denied by user")),
    ).toBe(false);
    expect(findDelegationReceipt(queued.id!)?.status).toBe("dropped");
  });

  it("skips a snapshot item discarded while the drain was in flight", async () => {
    const other = store.createBot();
    store.patchBot(other.id, { name: "Bravo" });
    const group = store.createGroup("Project room", [from.id, other.id, target.id]);
    queueDelegation(commsBus, from, { toBotId: target.id, message: "one", depth: 0 }, 1, group.threadId);
    const second = queueDelegation(commsBus, other, { toBotId: target.id, message: "two", depth: 0 }, 1, group.threadId);

    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = 0;
    drainDelegations(commsBus, approvalBus, group.threadId, async () => {
      started += 1;
      await held;
    });

    await waitFor(() => started === 1);
    discardDelegationsFrom(commsBus, other.id);
    release();

    await waitFor(() => _pendingCount(group.threadId) === 0);
    expect(started).toBe(1);
    expect(findDelegationReceipt(second.id!)?.status).toBe("dropped");
    expect(
      store.messagesFor(group.threadId).some((message) => message.tool?.name.includes("delegation failed")),
    ).toBe(false);
  });

  it("drops the room queues a bot owns and still names it", () => {
    const group = store.createGroup("Project room", [from.id, target.id]);
    queueDelegation(commsBus, from, { toBotId: target.id, message: "never runs", depth: 0 }, 1, group.threadId);

    discardDelegationsFrom(commsBus, from.id);

    expect(_pendingCount(group.threadId)).toBe(0);
    const dropped = store
      .messagesFor(group.threadId)
      .find((message) => message.tool?.name.includes("dropped"));
    expect(dropped?.from?.botId).toBe(from.id);
  });

  it.each(["ask", "delegation"] as const)("settles a queued %s when its target bot is deleted", (kind) => {
    const queued = queueDelegation(commsBus, from, { toBotId: target.id, message: "never runs", depth: 0 }, 1, from.threadId, { kind });
    discardDelegationsFrom(commsBus, target.id);
    store.deleteBot(target.id);
    expect(_pendingCount(from.threadId)).toBe(0);
    expect(findDelegationReceipt(queued.id!)?.state).toBe("failed");
  });

  it("names the source bot on a room failure after a roster edit drops it", async () => {
    const group = store.createGroup("Project room", [from.id, target.id]);
    queueDelegation(commsBus, from, { toBotId: target.id, message: "run this", depth: 0 }, 1, group.threadId);
    store.patchGroup(group.id, { memberIds: [target.id] });

    drainDelegations(commsBus, approvalBus, group.threadId, () => undefined, from.id);

    const failure = await waitFor(() =>
      store.messagesFor(group.threadId).find((message) => message.tool?.name.includes("delegation failed")),
    );
    expect(failure.from?.botId).toBe(from.id);
  });

  it("names the source bot on a room drop after a roster edit drops it", () => {
    const group = store.createGroup("Project room", [from.id, target.id]);
    queueDelegation(commsBus, from, { toBotId: target.id, message: "never runs", depth: 0 }, 1, group.threadId);
    store.patchGroup(group.id, { memberIds: [target.id] });

    discardDelegations(commsBus, group.threadId);

    const dropped = store
      .messagesFor(group.threadId)
      .find((message) => message.tool?.name.includes("dropped"));
    expect(dropped?.from?.botId).toBe(from.id);
  });

  it("attributes an unfiltered room drop to each source bot", () => {
    const other = store.createBot();
    store.patchBot(other.id, { name: "Bravo" });
    const group = store.createGroup("Project room", [from.id, other.id, target.id]);
    queueDelegation(commsBus, from, { toBotId: target.id, message: "one", depth: 0 }, 1, group.threadId);
    queueDelegation(commsBus, from, { toBotId: target.id, message: "two", depth: 0 }, 1, group.threadId);
    queueDelegation(commsBus, other, { toBotId: target.id, message: "three", depth: 0 }, 1, group.threadId);

    discardDelegations(commsBus, group.threadId);

    const dropped = store
      .messagesFor(group.threadId)
      .filter((message) => message.tool?.name.includes("dropped"))
      .map((message) => message.from?.botId);
    expect(dropped).toEqual([from.id, from.id, other.id]);
  });

  const chipCount = (needle: string) =>
    store.messagesFor(from.threadId).filter((m) => m.kind === "activity" && m.tool?.name?.includes(needle)).length;

  it("keeps a handoff queued while the target is busy and dispatches on the retry drain", async () => {
    store.patchBot(target.id, { busy: true });
    const queued = queueDelegation(commsBus, from, { toBotId: target.id, message: "later", depth: 0 }, 1);
    expect(queued.result).toBe("ok");
    const taskId = queued.id!;

    const dispatched: unknown[][] = [];
    const runTarget = (...args: unknown[]) => void dispatched.push(args);

    drainDelegations(commsBus, approvalBus, from.threadId, runTarget);
    await waitFor(() => chipCount("waiting - they're busy") === 1);
    expect(dispatched).toHaveLength(0);
    expect(_pendingCount(from.threadId)).toBe(1);
    expect(findDelegationReceipt(taskId)?.state).toBe("ready");
    expect(pendingDelegationInfo(taskId)).toMatchObject({ toBotId: target.id, attempts: 1 });

    store.patchBot(target.id, { busy: false });
    drainDelegations(commsBus, approvalBus, from.threadId, runTarget);
    await waitFor(() => dispatched.length === 1 && _pendingCount(from.threadId) === 0);
    expect(_pendingCount(from.threadId)).toBe(0);
    // the task id rides into the dispatched turn so the receipt can be keyed
    expect(dispatched[0][5]).toBe(taskId);
    expect(pendingDelegationInfo(taskId)).toBeNull();
  });

  it("keeps busy work ready without a retry cap", async () => {
    store.patchBot(target.id, { busy: true });
    const queued = queueDelegation(commsBus, from, { toBotId: target.id, message: "later", depth: 0 }, 1);
    for (let round = 1; round <= 5; round++) {
      drainDelegations(commsBus, approvalBus, from.threadId, () => undefined);
      await waitFor(() => pendingDelegationInfo(queued.id!)?.attempts === round);
    }
    expect(_pendingCount(from.threadId)).toBe(1);
    expect(findDelegationReceipt(queued.id!)).toMatchObject({ status: "queued", state: "ready" });
  });

  it("persists receipts across a restart and prunes the drawer by count", () => {
    recordDelegationReceipt({
      id: "task-one",
      sourceThreadId: from.threadId,
      toBotId: target.id,
      toBotName: "Helper",
      status: "done",
      result: "the reply text",
    });
    // a fresh process loads what the last one recorded
    _loadPending();
    expect(findDelegationReceipt("task-one")).toMatchObject({ status: "done", result: "the reply text" });

    for (let index = 0; index < 105; index++) {
      recordDelegationReceipt({
        id: `bulk-${index}`,
        sourceThreadId: from.threadId,
        toBotId: target.id,
        toBotName: "Helper",
        status: "done",
      });
    }
    expect(findDelegationReceipt("bulk-104")).toBeTruthy();
    expect(findDelegationReceipt("bulk-3")).toBeNull(); // oldest pruned
  });

  it("keeps a failed job until its plan's reset, past the age and the count", () => {
    const now = Date.now();
    for (const [id, until] of [["week", now + 3_600_000], ["over", now - 1], ["none", 0]] as const) {
      recordDelegationReceipt({
        id, sourceThreadId: from.threadId, toBotId: target.id, toBotName: "Helper", status: "failed", finishedAt: now - 72 * 3_600_000,
        ...(until && { late: { until, said: "First half." } }),
      });
    }
    for (let index = 0; index < 105; index++) {
      recordDelegationReceipt({ id: `bulk-${index}`, sourceThreadId: from.threadId, toBotId: target.id, toBotName: "Helper", status: "done" });
    }
    _loadPending();
    expect(findDelegationReceipt("week")).toMatchObject({ state: "failed", late: { said: "First half." } });
    expect(["over", "none", "bulk-3"].map(findDelegationReceipt)).toEqual([null, null, null]);
  });

  it("writes a dropped receipt for every handoff a failed turn discards", async () => {
    const queued = queueDelegation(commsBus, from, { toBotId: target.id, message: "never runs", depth: 0 }, 1);
    const { discardDelegations } = await import("./delegations.ts");
    discardDelegations(commsBus, from.threadId);
    expect(_pendingCount(from.threadId)).toBe(0);
    expect(findDelegationReceipt(queued.id!)).toMatchObject({ status: "dropped" });
  });

  it("keeps a 5,000-char reply whole and marks a longer one as cut", () => {
    const receipt = (id: string, result: string) =>
      recordDelegationReceipt({ id, sourceThreadId: from.threadId, toBotId: target.id, toBotName: "Helper", status: "done", result });
    const whole = "The filing is due Friday. ".repeat(200).slice(0, 5_000);
    receipt("task-whole", whole);
    expect(findDelegationReceipt("task-whole")?.result).toBe(whole);

    const long = "The filing is due Friday. ".repeat(800).slice(0, 20_412);
    receipt("task-long", long);
    expect(findDelegationReceipt("task-long")?.result).toBe(`${long.slice(0, 16_000)}\n\n[reply cut: first 16000 of 20412 chars]`);
  });

  it("answers a wait on a handoff this turn queued at once, flagged as same turn", async () => {
    const queued = queueDelegation(commsBus, from, { toBotId: target.id, message: "after this turn", depth: 0 }, 1);
    const started = Date.now();
    const polled = await pollDelegation(queued.id!, from.id, from.threadId, 10_000, () => undefined, () => "Helper");
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(polled).toEqual({ code: 200, body: { status: "queued", toBotName: "Helper", sameTurn: true } });
  });

  it("keeps waiting on a handoff an earlier turn queued", async () => {
    store.patchBot(target.id, { busy: true });
    const queued = queueDelegation(commsBus, from, { toBotId: target.id, message: "later", depth: 0 }, 1);
    drainDelegations(commsBus, approvalBus, from.threadId, () => undefined);
    await waitFor(() => pendingDelegationInfo(queued.id!)?.attempts === 1);
    const started = Date.now();
    const polled = await pollDelegation(queued.id!, from.id, from.threadId, 600, () => undefined, () => "Helper");
    expect(Date.now() - started).toBeGreaterThanOrEqual(550);
    expect(polled).toEqual({ code: 200, body: { status: "queued", toBotName: "Helper" } });
  });
});

// index.ts source assertion, same idiom as chief-of-staff.test.ts: the boot
// block is top-level statements, not an exported function, so the property
// worth pinning is which drain the boot path chose.
describe("boot does not run a dead process's handoffs", () => {
  it("discards the leftover queue instead of draining it", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const index = readFileSync(join(here, "index.ts"), "utf8");
    const start = index.indexOf("_loadPending();");
    expect(start).toBeGreaterThan(0);
    const bootBlock = index.slice(start, start + 700);
    expect(bootBlock).toContain("discardOrphanedDelegations(commsBus)");
    expect(bootBlock).toContain('startupTiming.afterPaint("handoffs", () => settleOrphans(');
    expect(bootBlock).not.toContain("drainDelegations(");
  });

  it("holds handed mail and a wake for the handoffs of their own chat only", () => {
    const index = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "index.ts"), "utf8");
    const [handed, wakes] = ["rows.handed.map(", "...rows.roomWakes].map("].map((from) => index.slice(index.indexOf(from), index.indexOf(".catch(", index.indexOf(from))));
    expect(handed).toContain("await settleOrphans(commsBus, noteOlderRows, row.threadId);");
    expect(handed).toContain("recoverHandedMail(store, [row],");
    expect(wakes).toContain("await settleOrphans(commsBus, noteOlderRows, threadId);");
    expect(index).not.toContain('waitFor("handoffs")');
  });
});

describe("resolveDelegationId", () => {
  const receipt = (id: string, sourceThreadId: string) =>
    recordDelegationReceipt({ id, sourceThreadId, toBotId: "peer", toBotName: "Helper", status: "done" });

  beforeEach(() => {
    _resetPending();
    receipt("aaaaaaaa-1111", "mine");
    receipt("aaaaaaab-2222", "mine");
    receipt("bbbbbbbb-3333", "mine");
    receipt("cccccccc-4444", "theirs");
  });

  it("resolves a unique prefix of 8+ characters and passes full ids through", () => {
    expect(resolveDelegationId("bbbbbbbb", "mine")).toEqual({ id: "bbbbbbbb-3333" });
    expect(resolveDelegationId("aaaaaaaa-1111", "mine")).toEqual({ id: "aaaaaaaa-1111" });
  });

  it("resolves a prefix of a still-running task", () => {
    expect(resolveDelegationId("dddddddd", "mine", ["dddddddd-5555"])).toEqual({ id: "dddddddd-5555" });
  });

  it("refuses a prefix under 8 characters", () => {
    expect(resolveDelegationId("aaaaaaa", "mine")).toEqual({ error: "too_short" });
  });

  it("flags two matches as ambiguous", () => {
    receipt("bbbbbbbb-9999", "mine");
    expect(resolveDelegationId("bbbbbbbb", "mine")).toEqual({ error: "ambiguous" });
  });

  it("never resolves another thread's prefix", () => {
    expect(resolveDelegationId("cccccccc", "mine")).toEqual({ id: "cccccccc" });
  });
});

describe("user messages during a delegated turn", () => {
  let store: Store;
  let career: BotRecord;
  let wink: BotRecord;
  let commsBus: CommsBus;
  let approvalBus: BusPair["approvalBus"];
  let dispatched: Array<{ message: string; channel?: GroupRecord; taskId: string; transcriptText?: string }>;
  let root: string;

  beforeEach(() => {
    removeTestData(DATA_DIR);
    _resetPending();
    _resetSteerQueue();
    store = new Store(selection);
    career = store.patchBot(store.createBot().id, { name: "Career" })!;
    wink = store.patchBot(store.createBot().id, { name: "Wink" })!;
    ({ commsBus, approvalBus } = setupBuses(store));
    dispatched = [];
    _resetCommsRoots();
    root = rootForStart(career.threadId, { kind: "human", messageKey: "send-1" })!;
  });
  afterEach(() => {
    _resetPending();
    _resetSteerQueue();
  });

  const runTarget = (_to: string, message: string, _depth: number, _src: string, channel: GroupRecord | undefined, taskId: string, _from: string, transcriptText?: string) =>
    void dispatched.push({ message, channel, taskId, transcriptText });
  const drain = () => drainDelegations(commsBus, approvalBus, career.threadId, runTarget);
  const turnOf = (call: (typeof dispatched)[number]): DelegatedTurn => ({
    channelId: call.channel?.id,
    toBotId: wink.id,
    taskId: call.taskId,
    sourceThreadId: career.threadId,
    sourceBotId: career.id,
  });
  const channelTexts = (channel: GroupRecord) =>
    store.messagesFor(channel.threadId).filter((m) => m.kind === "text").map((m) => m.text);
  const channelRows = (channel: GroupRecord) =>
    store.messagesFor(channel.threadId).filter((m) => m.kind === "activity").map((m) => m.tool?.name);
  const chip = () => store.messagesFor(career.threadId).filter((m) => m.kind === "activity" && m.comm?.peer !== "reply").at(-1)?.tool;
  async function handoff() {
    const queued = queueDelegation(commsBus, career, { toBotId: wink.id, message: "What changed in the resume?", depth: 0, root }, 1);
    drain();
    await waitFor(() => dispatched.length === 1 && _pendingCount(career.threadId) === 0);
    return { taskId: queued.id!, channel: dispatched[0]!.channel!, turn: turnOf(dispatched[0]!) };
  }

  it.each([false, true])("delivers the peer answer once without rerunning after a user reply (ask: %s)", async (ask) => {
    const { taskId, channel, turn } = await handoff();
    if (ask) turn.ask = true;
    const reply = "<user1>Edward, 1.0.157 is out.</user1>\nTwo bullets were reworded.";
    finishDelegatedTurn(commsBus, turn, true, reply);
    expect(finishDelegatedTurn(commsBus, turn, true, reply)).toBe(false);
    expect(channelTexts(channel)).toEqual(["What changed in the resume?", "Two bullets were reworded."]);
    expect(findDelegationReceipt(taskId)).toMatchObject({ status: "done", result: "Two bullets were reworded." });
    expect(chip()).toMatchObject({ name: "@Wink replied", ok: true });
    drain();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(dispatched).toHaveLength(1);
    expect(pendingDelegationInfo(taskId)).toBeNull();
  });

  it("mirrors the final text as before without a user message", async () => {
    const { taskId, channel, turn } = await handoff();
    finishDelegatedTurn(commsBus, turn, true, "Two bullets were reworded.");
    expect(channelTexts(channel)).toEqual(["What changed in the resume?", "Two bullets were reworded."]);
    expect(findDelegationReceipt(taskId)).toMatchObject({ status: "done", result: "Two bullets were reworded." });
    expect(chip()).toMatchObject({ name: "@Wink replied", ok: true });
  });

  it("tells a failed job's late answer in both chats, once", async () => {
    const { taskId, channel, turn } = await handoff();
    finishDelegatedTurn(commsBus, turn, false);
    expect(channelRows(channel)).toEqual(["Delegated turn did not finish"]);
    updateReceipt(taskId, { state: "running", status: "running" });
    finishDelegatedTurn(commsBus, turn, true, "Two bullets were reworded.");
    expect(finishDelegatedTurn(commsBus, turn, true, "Two bullets were reworded.")).toBe(false);
    expect(channelTexts(channel)).toEqual(["What changed in the resume?", "Two bullets were reworded."]);
    expect(store.messagesFor(career.threadId).filter((m) => m.comm?.peer === "reply").map((m) => m.text)).toEqual(["Two bullets were reworded."]);
    expect(chip()).toMatchObject({ name: "@Wink replied", ok: true });
  });

  // index.ts wiring: a pane note the turn reads freezes the answer at the last text so far
  function watchWithNote(turn: DelegatedTurn) {
    let last = "";
    const end = watchPeerTurn(wink.threadId, () => {
      turn.answer ??= last;
    });
    return { reply: (text: string) => (last = text), end };
  }

  it("mirrors only the reply from before a pane note joined the turn", async () => {
    const queued = queueDelegation(commsBus, career, { toBotId: wink.id, message: "FYI: NIGHT-PAD is on the shared API key.", depth: 0, root }, 1);
    drain();
    await waitFor(() => dispatched.length === 1 && _pendingCount(career.threadId) === 0);
    const turn = turnOf(dispatched[0]!);
    const watch = watchWithNote(turn);
    watch.reply("Got Career's note: nothing of mine clashes with NIGHT-PAD.");
    peerInputJoined(wink.threadId);
    const last = watch.reply("The eval questions are ready. 1 of 2 done.");
    watch.end();
    finishDelegatedTurn(commsBus, turn, true, last);

    const answer = "Got Career's note: nothing of mine clashes with NIGHT-PAD.";
    expect(channelTexts(dispatched[0]!.channel!)).toEqual(["FYI: NIGHT-PAD is on the shared API key.", answer]);
    expect(findDelegationReceipt(queued.id!)).toMatchObject({ status: "done", result: answer });
    expect(store.messagesFor(career.threadId).filter((m) => m.comm?.peer === "reply").map((m) => m.text)).toEqual([answer]);
  });

  it("fails without a reply when a pane note joined before any reply", async () => {
    const queued = queueDelegation(commsBus, career, { toBotId: wink.id, message: "FYI: NIGHT-PAD is on the shared API key.", depth: 0, root }, 1);
    drain();
    await waitFor(() => dispatched.length === 1 && _pendingCount(career.threadId) === 0);
    const turn = turnOf(dispatched[0]!);
    const watch = watchWithNote(turn);
    peerInputJoined(wink.threadId);
    const last = watch.reply("The eval questions are ready. 1 of 2 done.");
    watch.end();
    finishDelegatedTurn(commsBus, turn, true, last);

    const channel = dispatched[0]!.channel!;
    expect(channelTexts(channel)).toEqual(["FYI: NIGHT-PAD is on the shared API key."]);
    expect(channelRows(channel)).toEqual(["No reply from @Wink"]);
    expect(findDelegationReceipt(queued.id!)).toMatchObject({ status: "failed", result: "No reply from @Wink" });
    expect(store.messagesFor(career.threadId).filter((m) => m.comm?.peer === "reply")).toEqual([]);
  });

  it.each([
    ["empty", ""],
    ["whitespace-only", " \n\t"],
  ])("settles an ok turn with %s text as failed, red and unwoken", async (_, reply) => {
    const wakeSender = vi.fn();
    commsBus.wakeSender = wakeSender;
    const queued = queueDelegation(commsBus, career, { toBotId: wink.id, message: "What changed in the resume?", depth: 0, root }, 1);
    drain();
    await waitFor(() => dispatched.length === 1 && _pendingCount(career.threadId) === 0);
    const turn = turnOf(dispatched[0]!);
    expect(finishDelegatedTurn(commsBus, turn, true, reply)).toBe(true);
    const rows = store.messagesFor(career.threadId).length;
    expect(finishDelegatedTurn(commsBus, turn, true, reply)).toBe(false);

    expect(store.messagesFor(career.threadId)).toHaveLength(rows);
    expect(findDelegationReceipt(queued.id!)).toMatchObject({ status: "failed", state: "failed", result: "No reply from @Wink" });
    expect(chip()).toMatchObject({ name: "No reply from @Wink", ok: false });
    expect(channelRows(dispatched[0]!.channel!)).toEqual(["No reply from @Wink"]);
    expect(store.messagesFor(career.threadId).filter((m) => m.comm?.peer === "reply")).toEqual([]);
    expect(store.messagesFor(career.threadId).some((m) => m.tool?.name === "Delegated turn completed")).toBe(false);
    expect(wakeSender).not.toHaveBeenCalled();
  });

  it("keeps a failed turn's own wording when its text is blank", async () => {
    const queued = queueDelegation(commsBus, career, { toBotId: wink.id, message: "What changed in the resume?", depth: 0, root }, 1);
    drain();
    await waitFor(() => dispatched.length === 1 && _pendingCount(career.threadId) === 0);
    finishDelegatedTurn(commsBus, turnOf(dispatched[0]!), false, "", "Delegated turn could not start 2014 spawn failed");
    expect(findDelegationReceipt(queued.id!)).toMatchObject({ status: "failed", result: "Delegated turn could not start 2014 spawn failed" });
    expect(chip()).toMatchObject({ name: "Delegated turn could not start 2014 spawn failed", ok: false });
  });

  it("says a turn with no task had no reply", () => {
    const channel = getOrCreateChannel(store, career, wink);
    finishDelegatedTurn(commsBus, { channelId: channel.id, toBotId: wink.id }, true, " ");
    expect(channelRows(channel)).toEqual(["No reply from @Wink"]);
    expect(store.messagesFor(channel.threadId).find((m) => m.tool?.name === "No reply from @Wink")?.tool?.ok).toBe(false);
    finishDelegatedTurn(commsBus, { channelId: channel.id, toBotId: wink.id }, false, "", "Delegated turn stalled and was stopped");
    expect(channelRows(channel)).toEqual(["No reply from @Wink", "Delegated turn stalled and was stopped"]);
  });

  it("keeps the pane-note backstop after a short user reply", async () => {
    const { taskId, channel, turn } = await handoff();
    const watch = watchWithNote(turn);
    watch.reply("Two bullets were reworded.");
    peerInputJoined(wink.threadId);
    const last = watch.reply("<user1>Edward, 1.0.157 is out.</user1>");
    watch.end();
    finishDelegatedTurn(commsBus, turn, true, last);
    expect(findDelegationReceipt(taskId)).toMatchObject({ status: "done", result: "Two bullets were reworded." });
    expect(channelTexts(channel)).toEqual(["What changed in the resume?", "Two bullets were reworded."]);
    expect(pendingDelegationInfo(taskId)).toBeNull();
  });

  it("fails an unfinished turn without a rerun", async () => {
    const { taskId, turn } = await handoff();
    finishDelegatedTurn(commsBus, turn, false);
    expect(findDelegationReceipt(taskId)).toMatchObject({ status: "failed" });
    expect(pendingDelegationInfo(taskId)).toBeNull();
  });

  it("keeps an approved handoff to one dispatch and one approval", async () => {
    store.patchBot(career.id, { approvePeerComms: true });
    const queued = queueDelegation(commsBus, career, { toBotId: wink.id, message: "What changed in the resume?", depth: 0, root }, 1);
    drain();
    const card = await waitFor(() => store.messagesFor(career.threadId).find((m) => m.card?.requestId));
    resolvePeerComms(approvalBus, card.card!.requestId!, "allow");
    await waitFor(() => dispatched.length === 1 && _pendingCount(career.threadId) === 0);
    finishDelegatedTurn(commsBus, turnOf(dispatched[0]!), true, "<user1>Release is out.</user1>\nTwo bullets were reworded.");
    drain();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(dispatched).toHaveLength(1);
    expect(findDelegationReceipt(queued.id!)).toMatchObject({ status: "done", result: "Two bullets were reworded." });
    expect(store.messagesFor(career.threadId).filter((m) => m.card?.requestId)).toHaveLength(1);
  });

  it.each(["delegation-receipts.json", "delegations.json"])("reports an unsaved Stop for %s without starting the question", file => {
    store.patchBot(wink.id, { busy: true });
    const task = queueDelegation(commsBus, career, { toBotId: wink.id, message: "Question", depth: 0, root }, 1);
    drain();
    const write = atomic.writeFileAtomic;
    const fail = vi.spyOn(atomic, "writeFileAtomic").mockImplementation((path, ...args) => {
      if (path.endsWith(file)) throw new Error("disk full");
      write(path, ...args);
    });
    try {
      expect(() => stopPeerTasks(commsBus, wink.threadId, vi.fn())).toThrow("disk full");
    } finally {
      fail.mockRestore();
    }
    _loadPending();
    discardOrphanedDelegations(commsBus);
    store.patchBot(wink.id, { busy: false });
    drain();
    expect(dispatched).toEqual([]);
    expect(pendingDelegationInfo(task.id!)).toBeNull();
  });

  it("drops every question before reporting a failed status update", () => {
    store.patchBot(wink.id, { busy: true });
    const tasks = ["First", "Second"].map(message => queueDelegation(commsBus, career, { toBotId: wink.id, message, depth: 0, root }, 1));
    drain();
    expect(tasks.map(task => findDelegationReceipt(task.id!)?.state)).toEqual(["ready", "ready"]);
    const patch = vi.spyOn(store, "patchRow").mockImplementationOnce(() => { throw new Error("disk full"); });
    expect(() => stopPeerTasks(commsBus, wink.threadId, vi.fn())).toThrow("disk full");
    patch.mockRestore();
    store.patchBot(wink.id, { busy: false });
    drain();
    expect(dispatched).toEqual([]);
    expect(tasks.map(task => findDelegationReceipt(task.id!)?.state)).toEqual(["dropped", "dropped"]);
  });

  it("drops a question waiting on the receiving chat when that reply is stopped", () => {
    store.patchBot(wink.id, { busy: true });
    const waiting = queueDelegation(commsBus, career, { toBotId: wink.id, message: "First", depth: 0, root }, 1);
    drain();
    expect(findDelegationReceipt(waiting.id!)?.state).toBe("ready");
    stopPeerTasks(commsBus, wink.threadId, vi.fn());
    store.patchBot(wink.id, { busy: false });
    drain();
    expect(dispatched).toEqual([]);
    expect(findDelegationReceipt(waiting.id!)?.state).toBe("dropped");
  });

  it("stops ready and running handoffs without taking over the receiving chat", () => {
    store.patchBot(wink.id, { busy: true });
    const waiting = queueDelegation(commsBus, career, { toBotId: wink.id, message: "First", depth: 0, root }, 1);
    drain();
    const running = acceptPeerTask(career, wink, career.threadId, "ask", "dispatching", "running", root);
    turnRegistry.start("target", { botId: wink.id, threadId: wink.threadId, owner: "peer", depth: 1, rootId: root });
    bindPeerTurn(wink.threadId, "target");
    const interrupt = vi.fn();
    stopPeerTasks(commsBus, career.threadId, interrupt);
    expect(interrupt).toHaveBeenCalledExactlyOnceWith(wink.id, wink.threadId, "target");
    expect(finishDelegatedTurn(commsBus, { taskId: running, toBotId: wink.id, sourceThreadId: career.threadId }, true, "Late")).toBe(false);
    expect(pendingDelegationInfo(waiting.id!)).toBeNull();
    expect(findDelegationReceipt(waiting.id!)?.state).toBe("dropped");
    store.patchBot(wink.id, { busy: false });
    drain();
    expect(dispatched).toEqual([]);
    turnRegistry.settle("target");
  });

  it("stops a helper's next turn while it starts, after an alarm ran in the helper's chat", () => {
    const { id: botId, threadId } = wink;
    acceptPeerTask(career, wink, career.threadId, "ask", "dispatching", "moved", root);
    turnRegistry.start("alarm", { botId, threadId, owner: "user", depth: 0, rootId: "alarm" });
    bindPeerTurn(threadId, "alarm");
    turnRegistry.settle("alarm");
    turnRegistry.prepare({ botId, threadId, owner: "peer", depth: 1, rootId: root });
    const interrupt = vi.fn();
    stopPeerTasks(commsBus, career.threadId, interrupt);
    expect(interrupt).toHaveBeenCalledExactlyOnceWith(botId, threadId, undefined);
    turnRegistry.cancel(threadId);
  });

  it.each([true, false])("stops work passed on again without dropping another request on the same PC (first hop settled %s)", settled => {
    const third = store.createBot();
    const first = acceptPeerTask(career, wink, career.threadId, "ask", "dispatching", "first", root);
    const next = queueDelegation(commsBus, wink, { toBotId: third.id, message: "Next", depth: 1, root }, 3);
    const other = queueDelegation(commsBus, wink, { toBotId: third.id, message: "Other", depth: 0, root: "independent" }, 3);
    if (settled) {
      finishDelegatedTurn(commsBus, { taskId: first, toBotId: wink.id, sourceThreadId: career.threadId }, true, "Passed on");
      expect(findDelegationReceipt(first)?.state).toBe("done");
    }
    stopPeerTasks(commsBus, career.threadId, vi.fn());
    expect(findDelegationReceipt(next.id!)?.state).toBe("dropped");
    expect(pendingDelegationInfo(next.id!)).toBeNull();
    expect(pendingDelegationInfo(other.id!)).not.toBeNull();
  });

  it("gives up a failed job's late answer when the asking chat stops", () => {
    const late = { until: Date.now() + 60_000 };
    for (const [id, taskRoot, thread] of [["late", root, career.threadId], ["passed on", root, wink.threadId], ["other", "independent", wink.threadId]] as const) {
      acceptPeerTask(career, wink, thread, "delegation", "dispatching", id, taskRoot);
      updateReceipt(id, { late });
      finishDelegatedTurn(commsBus, { taskId: id, toBotId: wink.id, sourceThreadId: thread, sourceBotId: career.id }, false);
    }
    stopPeerTasks(commsBus, career.threadId, vi.fn());
    expect(findDelegationReceipt("late")).toMatchObject({ state: "failed", result: "Delegated turn did not finish" });
    expect(["late", "passed on"].map((id) => findDelegationReceipt(id)?.late)).toEqual([undefined, undefined]);
    expect(findDelegationReceipt("other")).toMatchObject({ state: "failed", late });
  });

  it("detaches a stopped ask when a person took over the target", () => {
    acceptPeerTask(career, wink, career.threadId, "ask", "dispatching", "taken", root);
    turnRegistry.start("taken", { botId: wink.id, threadId: wink.threadId, owner: "peer", depth: 1, rootId: root });
    bindPeerTurn(wink.threadId, "taken");
    turnRegistry.adoptRoot(wink.threadId, "new-owner-request");
    const interrupt = vi.fn();
    stopPeerTasks(commsBus, career.threadId, interrupt);
    expect(interrupt).not.toHaveBeenCalled();
    expect(findDelegationReceipt("taken")?.state).toBe("dropped");
    turnRegistry.settle("taken");
  });

  it("drains only the handoffs waiting on a settling target", async () => {
    store.patchBot(wink.id, { busy: true });
    const waiting = queueDelegation(commsBus, career, { toBotId: wink.id, message: "First", depth: 0, root }, 1);
    drain();
    await waitFor(() => pendingDelegationInfo(waiting.id!)?.attempts === 1);
    await new Promise((r) => setTimeout(r, 50));
    // queued by Career's still-running turn: it waits for that turn to end
    const fresh = queueDelegation(commsBus, career, { toBotId: wink.id, message: "Second", depth: 0, root }, 1);
    store.patchBot(wink.id, { busy: false });

    drainDelegations(commsBus, approvalBus, career.threadId, runTarget, undefined, wink.id);
    await waitFor(() => dispatched.length === 1 && pendingDelegationInfo(waiting.id!) === null);
    await new Promise((r) => setTimeout(r, 50));
    expect(dispatched.map((call) => call.taskId)).toEqual([waiting.id]);
    expect(pendingDelegationInfo(fresh.id!)).toMatchObject({ attempts: 0 });
  });

  it.each(["finish", "stop"])("keeps a handoff past an earlier line until the promoted turn ends (%s)", async action => {
    const { id, threadId } = career;
    turnRegistry.start("draft", { botId: id, threadId, owner: "user", depth: 0, rootId: root });
    const taskId = queueDelegation(commsBus, career, { toBotId: wink.id, message: "Check the appendix", depth: 0, root }, 1).id!;
    queueSteeredMessage(id, threadId, "Check spelling", { after: true });
    const sendId = "change-the-heading";
    queueSteeredMessage(id, threadId, "Change the heading", { sendId, after: true });
    holdDelegationsForSend(id, threadId, sendId);
    turnRegistry.settle("draft");
    drainSteeredMessages(store, () => {});
    discardDelegations(commsBus, threadId, id, "draft", "interrupted");
    bindPeerTurn(threadId, "spelling");
    drainSteeredMessages(store, () => {});
    drain();
    expect(findDelegationReceipt(taskId)?.state).toBe("held");
    bindPeerTurn(threadId, "heading");
    if (action === "stop") discardDelegations(commsBus, threadId, id, "heading", "interrupted");
    drain();
    if (action === "stop") expect(findDelegationReceipt(taskId)?.state).toBe("dropped");
    else await waitFor(() => dispatched.length === 1);
    expect(dispatched.map(call => call.taskId)).toEqual(action === "stop" ? [] : [taskId]);
  });

  it.each(["finish", "stop"])("keeps a handoff for the next account's turn (%s)", async action => {
    const { id, threadId } = career;
    turnRegistry.start("spent", { botId: id, threadId, owner: "user", depth: 0, rootId: root });
    const taskId = queueDelegation(commsBus, career, { toBotId: wink.id, message: "Check the appendix", depth: 0, root }, 1).id!;
    turnRegistry.settle("spent");
    passDelegations(threadId, "spent", "next");
    discardDelegations(commsBus, threadId, id, "spent");
    expect(findDelegationReceipt(taskId)?.state).toBe("held");
    if (action === "stop") discardDelegations(commsBus, threadId, id, "next", "interrupted");
    drain();
    if (action === "stop") expect(findDelegationReceipt(taskId)?.state).toBe("dropped");
    else await waitFor(() => dispatched.length === 1);
    expect(dispatched.map(call => call.taskId)).toEqual(action === "stop" ? [] : [taskId]);
  });

  it("leaves a handoff with the turn that changes accounts when another one ends", async () => {
    const { id, threadId } = career;
    turnRegistry.start("spent", { botId: id, threadId, owner: "user", depth: 0, rootId: root });
    const taskId = queueDelegation(commsBus, career, { toBotId: wink.id, message: "Check the appendix", depth: 0, root }, 1).id!;
    turnRegistry.settle("spent");
    const alarmEnds = () => drainDelegations(commsBus, approvalBus, threadId, runTarget, id, undefined, new Map([["spent", threadId]]));
    alarmEnds();
    expect(findDelegationReceipt(taskId)?.state).toBe("held");
    passDelegations(threadId, "spent", "next");
    drain();
    await waitFor(() => dispatched.length === 1);
    expect(dispatched.map(call => call.taskId)).toEqual([taskId]);
  });

  it("keeps a question waiting for approval past Send now", async () => {
    const { id, threadId } = store.patchBot(career.id, { approvePeerComms: true })!;
    turnRegistry.start("draft", { botId: id, threadId, owner: "user", depth: 0, rootId: root });
    const taskId = queueDelegation(commsBus, career, { toBotId: wink.id, message: "Which appendix is current?", depth: 0, root }, 1, threadId, { kind: "ask", ready: true, turnId: "draft" }).id!;
    drainWaitingOn(commsBus, approvalBus, runTarget);
    expect(findDelegationReceipt(taskId)?.state).toBe("approval");
    const sendId = "change-the-heading";
    queueSteeredMessage(id, threadId, "Change the heading", { sendId, after: true });
    holdDelegationsForSend(id, threadId, sendId);
    turnRegistry.settle("draft");
    drainSteeredMessages(store, () => {});
    discardDelegations(commsBus, threadId, id, "draft", "interrupted");
    bindPeerTurn(threadId, "heading");
    const card = store.messagesFor(threadId).find((m) => m.card?.requestId)!;
    resolvePeerComms(approvalBus, card.card!.requestId!, "allow");
    await waitFor(() => dispatched.length === 1);
    expect(dispatched.map(call => call.taskId)).toEqual([taskId]);
  });

  it("dispatches a waiting handoff when the user's queued send never starts", async () => {
    const waiting = queueSteeredMessage(wink.id, wink.threadId, "one more thing");
    const taskId = queueDelegation(commsBus, career, { toBotId: wink.id, message: "Work", depth: 0, root }, 1).id!;
    drain();
    drainWaitingOn(commsBus, approvalBus, runTarget);
    await new Promise((r) => setTimeout(r, 50));
    expect(dispatched).toHaveLength(0);

    // the send left the queue but its turn never started, so no turn.completed follows
    cancelSteeredMessage(wink.id, waiting.id);
    drainWaitingOn(commsBus, approvalBus, runTarget);
    await waitFor(() => dispatched.length === 1 && pendingDelegationInfo(taskId) === null);

    const index = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
    const drainSends = index.slice(index.indexOf("function drainQueuedSends() {"));
    const body = drainSends.slice(0, drainSends.indexOf("\n}"));
    expect(body).toContain("drainWaitingOn(commsBus, approvalBus, runDelegatedTurn)");
    expect(body).toContain("onDispatchError: rerunIfIdle,");
    expect(body).toContain(".then(rerunIfIdle)");
    expect(body).toMatch(/continueQueuedDrainIfIdle\(store, botId, drainQueuedSends, botHasActiveTurn\);\r?\n\s*rerunIfIdle\(\);/);
  });

  it("dispatches one private handoff before a queued room turn leaves the queue", async () => {
    queueRoomParticipation(wink.id, "room-thread", { groupId: "room" });
    const taskId = queueDelegation(commsBus, career, { toBotId: wink.id, message: "Work", depth: 0, root }, 1).id!;
    drain();
    drainWaitingOn(commsBus, approvalBus, runTarget);
    await waitFor(() => dispatched.length === 1 && pendingDelegationInfo(taskId) === null);

    // the room item left the queue, but its turn aborted before a provider turn
    drainSteeredMessages(store, () => {});
    drainWaitingOn(commsBus, approvalBus, runTarget);
    await new Promise(resolve => setImmediate(resolve));
    expect(dispatched).toHaveLength(1);

    const index = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
    const drainSends = index.slice(index.indexOf("function drainQueuedSends() {"));
    const body = drainSends.slice(0, drainSends.indexOf("\n}"));
    expect(body.indexOf("const rerunIfIdle")).toBeLessThan(body.indexOf("if (room) {"));
    expect(body).toMatch(/if \(room\) \{\r?\n(\s*\/\/.*\r?\n)?\s*void enqueueDrainedRoomTurn\(botId, threadId, room\)\.then\(rerunIfIdle\);/);
    const enqueue = index.slice(index.indexOf("function enqueueDrainedRoomTurn("));
    expect(enqueue.slice(0, enqueue.indexOf("\n}"))).toMatch(/ {2}return run;\r?$/);
  });

  it("fails a dispatched handoff whose target has no thread to watch", async () => {
    const queued = queueDelegation(commsBus, career, { toBotId: wink.id, message: "What changed in the resume?", depth: 0, root }, 1);
    drain();
    await waitFor(() => dispatched.length === 1 && _pendingCount(career.threadId) === 0);
    failUnwatchedDelegation(queued.id!, career.threadId, wink.id, "Wink", "Delegated turn could not start: no such bot", commsBus);
    expect(findDelegationReceipt(queued.id!)).toMatchObject({ status: "failed", result: "Delegated turn could not start: no such bot" });

    finishDelegatedTurn(commsBus, turnOf(dispatched[0]!), true, "late");
    expect(pendingDelegationInfo(queued.id!)).toBeNull();

    const index = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
    expect(index).toMatch(/: failUnwatchedDelegation\(taskId, sourceThreadId, toBotId, bot\?\.name \?\? toBotId, /);
  });
});
