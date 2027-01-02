// The approval card's LIFECYCLE, as opposed to its verdict. A card that is
// raised but never settled keeps matching the client's "unanswered" filter,
// and the composer stays disabled behind it — so a gate that works
// perfectly can still make a thread unusable. These tests pin the settle.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import type { ModelSelection } from "./contracts.ts";
import {
  cancelPeerApprovalsFor,
  cancelPeerApprovalsForThread,
  dismissStalePeerCards,
  peerAllowKey,
  requestPeerApproval,
  resolvePeerComms,
  type ApprovalBus,
} from "./peer-approval.ts";
import { closeMessageDb } from "./message-db.ts";
import { bootRowsNow } from "./testing/boot-rows.ts";
import { Store, type BotRecord } from "./store.ts";
import { removeTestData } from "./testing/test-home.ts";

const selection = (): ModelSelection => ({ instanceId: "claude", model: "fake-model" });

function pendingCard(store: Store, bot: BotRecord) {
  return store
    .messagesFor(bot.threadId)
    .find((m) => m.kind === "options" && m.card?.requestId && !m.card.answered && !m.card.dismissed);
}

describe("peer approval card lifecycle", () => {
  let store: Store;
  let bus: ApprovalBus;
  let from: BotRecord;
  let target: BotRecord;

  beforeEach(() => {
    store = new Store(selection);
    from = store.patchBot(store.createBot().id, { name: "Asker", approvePeerComms: true })!;
    target = store.patchBot(store.createBot().id, { name: "Helper" })!;
    bus = { store, broadcast: () => {} };
  });

  afterEach(() => {
    closeMessageDb();
    removeTestData(DATA_DIR);
  });

  it("names the asking bot on a card in a group, where another bot may be at work", () => {
    const group = store.createGroup("Room", [from.id, target.id]);
    void requestPeerApproval(bus, from, target, "ping", "ask_bot", group.threadId);
    void requestPeerApproval(bus, from, target, "ping", "ask_bot");
    expect(store.messagesFor(group.threadId).at(-1)?.card?.askerId).toBe(from.id);
    expect(pendingCard(store, from)?.card).not.toHaveProperty("askerId");
    cancelPeerApprovalsFor(from.id);
  });

  it("settles the card when the user allows, so the composer unblocks", async () => {
    const verdict = requestPeerApproval(bus, from, target, "ping", "ask_bot");
    const card = pendingCard(store, from);
    expect(card).toBeTruthy();

    expect(resolvePeerComms(bus, card!.card!.requestId!, "allow")).toBe(true);
    expect(await verdict).toBe("allow");

    // the card the client renders must now be answered — this is the bit
    // whose absence bricked the thread
    const settled = store.messagesFor(from.threadId).find((m) => m.id === card!.id);
    expect(settled?.card?.answered).toBe("allow");
    expect(settled?.card?.dismissed).toBe(false);
    expect(pendingCard(store, from)).toBeUndefined();
  });

  it("settles the card on deny too", async () => {
    const verdict = requestPeerApproval(bus, from, target, "ping", "delegate_bot");
    const card = pendingCard(store, from)!;
    resolvePeerComms(bus, card.card!.requestId!, "deny");
    expect(await verdict).toBe("deny");
    expect(store.messagesFor(from.threadId).find((m) => m.id === card.id)?.card?.answered).toBe("deny");
  });

  it("answers an unknown requestId as not-ours, so provider cards still route", () => {
    expect(resolvePeerComms(bus, "not-a-peer-request", "allow")).toBe(false);
  });

  it("keys persistent grants by target identity, not mutable or duplicate names", async () => {
    const originalName = target.name;
    store.patchBot(from.id, { alwaysAllow: [peerAllowKey("ask_bot", target.id)] });
    store.patchBot(target.id, { name: "Renamed helper" });

    await expect(requestPeerApproval(bus, from, target, "ping", "ask_bot")).resolves.toBe("allow");
    expect(pendingCard(store, from)).toBeUndefined();

    const impostor = store.patchBot(store.createBot().id, { name: originalName })!;
    const verdict = requestPeerApproval(bus, from, impostor, "ping", "ask_bot");
    const card = pendingCard(store, from);
    expect(card).toBeTruthy();
    cancelPeerApprovalsFor(impostor.id);
    await expect(verdict).resolves.toBe("deny");
  });

  it("denies and settles when the bot on either side is deleted", async () => {
    const verdict = requestPeerApproval(bus, from, target, "ping", "ask_bot");
    const card = pendingCard(store, from)!;

    cancelPeerApprovalsFor(target.id);

    expect(await verdict).toBe("deny");
    const settled = store.messagesFor(from.threadId).find((m) => m.id === card.id);
    expect(settled?.card?.answered).toBe("deny");
    expect(settled?.card?.dismissed).toBe(true); // not the user's answer
  });

  it("denies and settles approvals owned by an interrupted thread", async () => {
    const verdict = requestPeerApproval(bus, from, target, "ping", "ask_bot");
    const card = pendingCard(store, from)!;

    cancelPeerApprovalsForThread(from.threadId);

    expect(await verdict).toBe("deny");
    const settled = store.messagesFor(from.threadId).find((m) => m.id === card.id);
    expect(settled?.card?.answered).toBe("deny");
    expect(settled?.card?.dismissed).toBe(true);
    expect(pendingCard(store, from)).toBeUndefined();
  });

  it("dismisses cards left by a previous run, which nothing can answer", () => {
    // a card on disk whose in-memory approval died with the process
    const orphan = store.appendMessage(from.threadId, {
      role: "bot",
      kind: "options",
      card: {
        title: "@Asker wants to contact @Helper",
        subtitle: "ping",
        options: ["Allow", "Deny"],
        requestId: "from-a-dead-process",
        tool: "ask_bot",
      },
    });

    expect(dismissStalePeerCards(bus, bootRowsNow().peerCards)).toBe(1);
    const settled = store.messagesFor(from.threadId).find((m) => m.id === orphan.id);
    expect(settled?.card?.dismissed).toBe(true);
    // and it is idempotent — a second boot must not re-dismiss or double count
    expect(dismissStalePeerCards(bus, bootRowsNow().peerCards)).toBe(0);
  });

  it("a decision from another PC must name the waiting card and chat", async () => {
    const result = requestPeerApproval(bus, from, target, "ping", "ask_bot");
    const card = pendingCard(store, from)!;
    const request = card.card!.requestId!;
    expect(resolvePeerComms(bus, request, "allow", { threadId: target.threadId, cardId: card.id })).toBe(false);
    expect(resolvePeerComms(bus, request, "allow", { threadId: from.threadId, cardId: "other" })).toBe(false);
    expect(resolvePeerComms(bus, request, "deny", { threadId: from.threadId, cardId: card.id })).toBe(true);
    expect(await result).toBe("deny");
  });

  it("a restart leaves the other PC's approval to contact a bot open", () => {
    const request = store.appendMessage(from.threadId, {
      role: "bot", kind: "options", card: { title: "Ask?", subtitle: "", options: ["Allow", "Deny"], requestId: "there", tool: "ask_bot" },
    });
    const rows = bootRowsNow().peerCards;
    expect(rows).toContainEqual({ threadId: from.threadId, id: request.id });
    expect(dismissStalePeerCards(bus, rows, () => "laptop")).toBe(0);
    expect(store.row(from.threadId, request.id)?.card?.answered).toBeUndefined();
  });

  it("finds stale cards at boot without loading threads that have none", () => {
    store.appendMessage(target.threadId, { role: "user", kind: "text", text: "no cards here" });
    const orphan = store.appendMessage(from.threadId, {
      role: "bot",
      kind: "options",
      card: { title: "@Asker wants to contact @Helper", subtitle: "ping", options: ["Allow", "Deny"], requestId: "boot-dead-process", tool: "ask_bot" },
    });
    const booted = new Store(selection);
    expect(dismissStalePeerCards({ store: booted, broadcast: () => {} }, bootRowsNow().peerCards)).toBe(1);
    expect(booted.messagesFor(from.threadId).find((message) => message.id === orphan.id)?.card?.dismissed).toBe(true);
    expect((booted as unknown as { threads: Map<string, unknown> }).threads.has(target.threadId)).toBe(false);
  });

  it("dismisses stale cards in non-active task threads", () => {
    const background = store.createTask(from.id, "Background", false)!;
    const orphan = store.appendMessage(background.threadId, {
      role: "bot",
      kind: "options",
      card: {
        title: "@Asker wants to contact @Helper",
        subtitle: "ping",
        options: ["Allow", "Deny"],
        requestId: "background-dead-process",
        tool: "ask_bot",
      },
    });

    expect(dismissStalePeerCards(bus, bootRowsNow().peerCards)).toBe(1);
    expect(
      store.messagesFor(background.threadId).find((message) => message.id === orphan.id)?.card?.dismissed,
    ).toBe(true);
  });

  it("leaves a live card alone at boot", async () => {
    void requestPeerApproval(bus, from, target, "ping", "ask_bot");
    expect(pendingCard(store, from)).toBeTruthy();
    expect(dismissStalePeerCards(bus, bootRowsNow().peerCards)).toBe(0);
    expect(pendingCard(store, from)).toBeTruthy();
    cancelPeerApprovalsFor(from.id); // don't leave a timer pending
  });

  it("dismisses stale peer cards in current and previous room tasks on boot", () => {
    const room = store.createGroup("Room", [from.id, target.id]);
    const previousThreadId = room.threadId;
    const current = store.createGroupTask(room.id, "Current")!;
    const cards = [previousThreadId, current.threadId].map((threadId) => ({
      threadId,
      message: store.appendMessage(threadId, {
        role: "bot",
        kind: "options",
        card: {
          title: "Contact Helper",
          subtitle: "ping",
          options: ["Allow", "Deny"],
          requestId: `dead-process-${threadId}`,
          tool: "ask_bot",
        },
      }),
    }));

    expect(dismissStalePeerCards(bus, bootRowsNow().peerCards)).toBe(2);
    for (const { threadId, message } of cards) {
      expect(store.messagesFor(threadId).find((item) => item.id === message.id)?.card).toMatchObject({
        answered: "deny", dismissed: true,
      });
    }
    expect(dismissStalePeerCards(bus, bootRowsNow().peerCards)).toBe(0);
  });

  it("keeps a peer approval card open past 15 minutes until the user answers", async () => {
    vi.useFakeTimers();
    try {
      const verdict = requestPeerApproval(bus, from, target, "ping", "ask_bot");
      const card = pendingCard(store, from);
      expect(card).toBeTruthy();

      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(pendingCard(store, from)?.id).toBe(card!.id);

      expect(resolvePeerComms(bus, card!.card!.requestId!, "allow")).toBe(true);
      await expect(verdict).resolves.toBe("allow");
    } finally {
      vi.useRealTimers();
    }
  });
});
