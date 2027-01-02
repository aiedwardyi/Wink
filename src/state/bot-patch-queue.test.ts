import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createBotPatchQueue, type BotUpdatePatch } from "./bot-patch-queue";
import { descriptionSaveStatus } from "./description-save-status";
import type { Bot, BotAnnouncement } from "./store";

const bot = (overrides: Partial<Bot> = {}): Bot => ({
  id: "bot-1",
  threadId: "thread-1",
  name: "Maus",
  title: "Helper",
  description: "",
  notifications: true,
  color: "green",
  unread: false,
  modelSelection: { instanceId: "fixture", model: "default" },
  messages: [],
  ...overrides,
});

interface DeferredBot {
  promise: Promise<BotAnnouncement>;
  resolve: (value: BotAnnouncement) => void;
  reject: (error: Error) => void;
}

const deferredBot = (): DeferredBot => {
  let resolve!: DeferredBot["resolve"];
  let reject!: DeferredBot["reject"];
  const promise = new Promise<BotAnnouncement>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
};

describe("bot patch queue", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("coalesces upload then remove so an older avatar can never resurrect", async () => {
    const sent: BotUpdatePatch[] = [];
    const authoritative = vi.fn();
    const queue = createBotPatchQueue({
      send: async (_botId, patch) => {
        sent.push(patch);
        return bot({ ...patch });
      },
      reconcile: async () => bot(),
      onAuthoritative: authoritative,
      onError: vi.fn(),
    });

    queue.enqueue(
      "bot-1",
      { avatarUrl: "/api/attachments/avatar.webp", avatarCrop: "circle" },
      bot(),
    );
    await vi.advanceTimersByTimeAsync(200);
    queue.enqueue("bot-1", { avatarUrl: null, avatarCrop: "mascot" }, bot());
    await vi.advanceTimersByTimeAsync(399);
    expect(sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);

    expect(sent).toEqual([{ avatarUrl: null, avatarCrop: "mascot" }]);
    expect(authoritative).toHaveBeenLastCalledWith(
      expect.objectContaining({ avatarUrl: null, avatarCrop: "mascot" }),
      {},
    );
  });

  it("serializes in-flight profile edits and overlays only the later values", async () => {
    const first = deferredBot();
    const second = deferredBot();
    const sent: BotUpdatePatch[] = [];
    const authoritative = vi.fn();
    const queue = createBotPatchQueue({
      send: (_botId, patch) => {
        sent.push(patch);
        return sent.length === 1 ? first.promise : second.promise;
      },
      reconcile: async () => bot(),
      onAuthoritative: authoritative,
      onError: vi.fn(),
    });

    queue.enqueue("bot-1", { name: "First" }, bot());
    await vi.advanceTimersByTimeAsync(400);
    queue.enqueue(
      "bot-1",
      {
        name: "Second",
        title: "Updated title",
        description: "Updated description",
        notifications: false,
        voice: "voice-2",
        speakReplies: true,
      },
      bot(),
    );
    await vi.advanceTimersByTimeAsync(400);
    expect(sent).toEqual([{ name: "First" }]);

    first.resolve(bot({ name: "First" }));
    await vi.runAllTicks();
    await Promise.resolve();
    expect(authoritative).toHaveBeenLastCalledWith(
      expect.objectContaining({ name: "First" }),
      expect.objectContaining({ name: "Second", voice: "voice-2", speakReplies: true }),
    );
    expect(sent[1]).toMatchObject({
      name: "Second",
      title: "Updated title",
      description: "Updated description",
      notifications: false,
      voice: "voice-2",
      speakReplies: true,
    });

    second.resolve(bot({ name: "Second", voice: "voice-2", speakReplies: true }));
    await vi.runAllTicks();
    await queue.flush("bot-1");
    expect(authoritative).toHaveBeenLastCalledWith(
      expect.objectContaining({ name: "Second", voice: "voice-2", speakReplies: true }),
      {},
    );
  });

  it("keeps newer Instructions after the stream has confirmed the local edit", async () => {
    const answer = deferredBot();
    let shown = bot();
    const queue = createBotPatchQueue({
      send: () => answer.promise,
      reconcile: async () => shown,
      onAuthoritative: (fields, later) => { shown = { ...shown, ...fields, ...later }; },
      onError: vi.fn(),
    });
    const frame = (description: string) => {
      const row = bot({ description });
      shown = { ...row, ...queue.overlayFor(row.id, row) };
    };
    queue.enqueue(shown.id, { description: "Desktop", title: "Guide" }, shown);
    const saved = queue.flush(shown.id);
    frame("Before");
    expect(shown.description).toBe("Desktop");
    frame("Desktop");
    frame("Phone");
    answer.resolve(bot({ description: "Desktop", title: "Guide" }));
    await saved;
    expect(shown).toMatchObject({ description: "Phone", title: "Guide" });
  });

  it("clears the saving mark when a confirmed edit closes before the reply", async () => {
    const answer = deferredBot();
    const queue = createBotPatchQueue({
      send: () => answer.promise, reconcile: async () => null, onAuthoritative: vi.fn(), onError: vi.fn(),
    });
    queue.enqueue("bot-1", { description: "Desktop" }, bot());
    const saved = queue.flush("bot-1");
    queue.overlayFor("bot-1", bot({ description: "Desktop" }));
    queue.dispose();
    answer.resolve(bot({ description: "Desktop" }));
    await saved;
    expect(descriptionSaveStatus("bot-1")).toBeNull();
  });

  it("reconciles a rejected optimistic profile value to the server bot", async () => {
    const authoritative = vi.fn();
    const onError = vi.fn();
    const serverBot = bot({ name: "Server name" });
    const queue = createBotPatchQueue({
      send: async () => {
        throw new Error("name must be at most 100 characters");
      },
      reconcile: async () => serverBot,
      onAuthoritative: authoritative,
      onError,
    });

    queue.enqueue("bot-1", { name: "x".repeat(101) }, bot());
    await vi.advanceTimersByTimeAsync(400);

    expect(authoritative).toHaveBeenCalledWith({ id: "bot-1", name: "Server name" }, {});
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: "name must be at most 100 characters" }),
      "bot-1",
    );
  });

  it.each(["saved", "refused", "unknown"])("a save without a reply fails only when the bot does not have it (%s)", async (outcome) => {
    const onError = vi.fn();
    const failed = vi.fn();
    const queue = createBotPatchQueue({
      send: async () => {
        throw new Error("link lost");
      },
      reconcile: async () => {
        if (outcome === "unknown") throw new Error("still away");
        return bot({ autoApprove: outcome === "saved" });
      },
      onAuthoritative: vi.fn(),
      onError,
    });

    queue.enqueue("bot-1", { autoApprove: true, acknowledgeLocalAuto: true }, bot(), failed);
    await vi.advanceTimersByTimeAsync(400);

    const times = outcome === "saved" ? 0 : 1;
    expect(failed).toHaveBeenCalledTimes(times);
    expect(onError).toHaveBeenCalledTimes(times);
  });

  it("releases the next line when the link is lost during the read after a refused save", async () => {
    const posted = vi.fn(async () => ({}));
    let reading!: AbortSignal;
    const queue = createBotPatchQueue({
      send: async () => { throw new Error("refused"); },
      reconcile: async (_id, signal) => new Promise<never>((_, reject) => {
        reading = signal;
        signal.addEventListener("abort", () => reject(signal.reason));
      }),
      onAuthoritative: vi.fn(),
      onError: vi.fn(),
    });
    queue.enqueue("bot-1", { name: "First" }, bot());
    const line = queue.inTurn("bot-1", posted, "line");
    await vi.runAllTimersAsync();
    expect(posted).not.toHaveBeenCalled();
    for (const request of queue.requests()) request.abort();
    expect(reading.aborted).toBe(true);
    await line;
    expect(posted).toHaveBeenCalledOnce();
    await queue.flush("bot-1");
    expect(queue.requests()).toEqual([]);
  });

  it("ends a queued change on deletion but leaves it for the next window on close", () => {
    const ended = vi.fn();
    const queue = createBotPatchQueue({
      send: async () => bot(), reconcile: async () => null, onAuthoritative: vi.fn(), onError: vi.fn(),
    });
    queue.enqueue("bot-1", { name: "First" }, bot(), undefined, { id: "one", behind: ["line"], waiting: () => true, ended });
    queue.enqueue("bot-2", { name: "Second" }, bot(), undefined, { id: "two", behind: ["line"], waiting: () => true, ended });
    queue.cancel("bot-1");
    expect(ended).toHaveBeenCalledOnce();
    queue.dispose();
    expect(ended).toHaveBeenCalledOnce();
  });

  it("does not restore a bot whose queued mutation was cancelled for deletion", async () => {
    const request = deferredBot();
    const authoritative = vi.fn();
    const queue = createBotPatchQueue({
      send: async () => request.promise,
      reconcile: async () => null,
      onAuthoritative: authoritative,
      onError: vi.fn(),
    });

    queue.enqueue("bot-1", { name: "Pending" }, bot());
    await vi.advanceTimersByTimeAsync(400);
    queue.cancel("bot-1");
    request.resolve(bot({ name: "Pending" }));
    await vi.runAllTicks();
    await Promise.resolve();

    expect(authoritative).not.toHaveBeenCalled();
    expect(queue.overlayFor("bot-1")).toEqual({});
  });

  it("does not restore a bot cancelled while a failed mutation is reconciling", async () => {
    const reconciliation = deferredBot();
    const authoritative = vi.fn();
    const onError = vi.fn();
    const reconcile = vi.fn(async () => reconciliation.promise);
    const queue = createBotPatchQueue({
      send: async () => {
        throw new Error("patch failed");
      },
      reconcile,
      onAuthoritative: authoritative,
      onError,
    });

    queue.enqueue("bot-1", { name: "Pending" }, bot());
    await vi.advanceTimersByTimeAsync(400);
    expect(reconcile).toHaveBeenCalledOnce();

    queue.cancel("bot-1");
    reconciliation.resolve(bot({ name: "Server name" }));
    await vi.runAllTicks();
    await Promise.resolve();

    expect(authoritative).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(queue.overlayFor("bot-1")).toEqual({});
  });

  it("carries acknowledgeLocalAuto to the wire but never into a state overlay", async () => {
    // The consent flag is the server's proof the local-auto warning dialog was
    // shown (server/index.ts gate). Coalesced with other edits it must still
    // reach the HTTP body — and must never fold back into renderer bot state.
    const sent: BotUpdatePatch[] = [];
    const overlays: BotUpdatePatch[] = [];
    const queue = createBotPatchQueue({
      send: async (_botId, patch) => {
        sent.push(patch);
        return bot();
      },
      reconcile: async () => bot(),
      onAuthoritative: (_bot, overlay) => overlays.push(overlay),
      onError: vi.fn(),
    });

    queue.enqueue("bot-1", { computer: "local", acknowledgeLocalAuto: true }, bot());
    queue.enqueue("bot-1", { title: "Ops" }, bot());
    expect(queue.overlayFor("bot-1")).toEqual({ computer: "local", title: "Ops" });
    await vi.advanceTimersByTimeAsync(400);
    await queue.flush("bot-1");

    expect(sent).toEqual([{ computer: "local", acknowledgeLocalAuto: true, title: "Ops" }]);
    for (const overlay of overlays) expect(overlay).not.toHaveProperty("acknowledgeLocalAuto");
  });

  it("revive undoes a dispose, so StrictMode's dev probe cannot kill saving", async () => {
    // StrictMode mounts, runs the cleanup once against the same memoized
    // queue, and mounts again. dispose → revive must leave a working queue.
    const sent: BotUpdatePatch[] = [];
    const queue = createBotPatchQueue({
      send: async (_botId, patch) => {
        sent.push(patch);
        return bot();
      },
      reconcile: async () => bot(),
      onAuthoritative: vi.fn(),
      onError: vi.fn(),
    });

    queue.dispose();
    queue.revive();
    queue.enqueue("bot-1", { title: "still saves" }, bot());
    await vi.advanceTimersByTimeAsync(400);
    await queue.flush("bot-1");
    expect(sent).toEqual([{ title: "still saves" }]);
  });
});
