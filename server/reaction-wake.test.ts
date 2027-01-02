import { mkdirSync, readFileSync } from "node:fs";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";

import { reactionSystemGuidance } from "../shared/reactions.ts";
import { DATA_DIR } from "./config.ts";
import { createReactionWake, REACTION_WAKE_PROMPT, wakesOnThumbsDown } from "./reaction-wake.ts";
import { composeUserTurnPrompt, transcriptText, userTurnReactionKeys } from "./replies.ts";
import { closeJoinedDb, roomTaskThreads, setMyRoomBotTurn } from "./rooms/joined.ts";
import { Store } from "./store.ts";
import { createThreadRoutes } from "./thread-routes.ts";
import { removeTestData } from "./testing/test-home.ts";

const THUMBS_DOWN_LINE = "User 👎 (";

function chat(opts: { busy?: boolean; group?: boolean; roomTask?: boolean; notes?: boolean } = {}) {
  removeTestData(DATA_DIR);
  const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
  const bot = store.createBot({ name: "Duet" }, { seedMessages: false });
  let threadId = opts.group ? store.createGroup("Room", [bot.id]).threadId : bot.threadId;
  if (opts.notes) threadId = store.createTask(bot.id, "Notes from Room", false, { id: "g1", name: "Room" })!.threadId;
  if (opts.roomTask) {
    threadId = store.createTask(bot.id, "Room task", false)!.threadId;
    mkdirSync(DATA_DIR, { recursive: true });
    setMyRoomBotTurn("r1", "tb-AAAAAAAAAAAAAAAA", threadId, 0);
  }
  const ask = store.appendMessage(threadId, { role: "user", kind: "text", text: "plan the trip" });
  const reply = store.appendMessage(threadId, { role: "bot", kind: "text", text: "Here is a long plan" });
  // composes and records like startTurn: prompt from the delivered keys, keys marked once dispatched
  let replayed: { text: string }[] | undefined;
  const turn = (text: string, trigger?: string) => {
    const turnOpts = { messages: store.activePath(threadId), userName: "User", replayedTranscript: replayed, delivered: store.taskByThread(bot.id, threadId)?.reactionsDelivered, keepMessageId: trigger };
    const prompt = composeUserTurnPrompt(text, turnOpts);
    store.markReactionsDelivered(bot.id, threadId, userTurnReactionKeys(turnOpts));
    return prompt;
  };
  const prompts: string[] = [];
  const wake = vi.fn((_botId: string, _threadId: string, messageId?: string) => { prompts.push(turn(REACTION_WAKE_PROMPT, messageId)); });
  const reacted = createReactionWake({ store, sideThreads: roomTaskThreads, busy: () => opts.busy === true, wake });
  const route = createThreadRoutes({ dataDir: DATA_DIR, store, threadSyncGate: { enabled: false }, pullSyncedThread: vi.fn(), clientMessage: (message: unknown) => message, reacted } as unknown as Parameters<typeof createThreadRoutes>[0]);
  const react = async (emoji: string, messageId = reply.id) => {
    const req = Readable.from([JSON.stringify({ emoji })]) as unknown as IncomingMessage;
    const res = { writeHead: () => {}, setHeader: () => {}, end: () => {} } as unknown as ServerResponse;
    await route.reaction(req, res, ["", threadId, messageId] as RegExpMatchArray);
  };
  return { store, bot, threadId, ask, reply, wake, prompts, react, turn, replay: (lines: { text: string }[]) => { replayed = lines; } };
}

describe("reaction wake", () => {
  it("starts one turn on a thumbs-down in an idle 1:1 chat, carrying the mark", async () => {
    const { store, threadId, wake, prompts, react } = chat();
    const before = store.activePath(threadId).length;
    await react("👎");
    expect(wake).toHaveBeenCalledOnce();
    expect(prompts[0]!.split(THUMBS_DOWN_LINE)).toHaveLength(2);
    expect(prompts[0]!.endsWith(REACTION_WAKE_PROMPT)).toBe(true);
    expect(store.activePath(threadId)).toHaveLength(before);
  });

  it("does not wake again when the delivered mark is removed and re-added", async () => {
    const { wake, react, turn } = chat();
    await react("👎");
    await react("👎");
    await react("👎");
    expect(wake).toHaveBeenCalledOnce();
    expect(turn("next")).not.toContain(THUMBS_DOWN_LINE);
  });

  it("wakes again for a thumbs-down re-added after a turn sent while the mark was off", async () => {
    const { store, threadId, wake, react, turn } = chat();
    await react("👎");
    await react("👎");
    store.appendMessage(threadId, { role: "user", kind: "text", text: "Make it shorter" });
    turn("Make it shorter");
    await react("👎");
    expect(wake).toHaveBeenCalledTimes(2);
  });

  it("finds the woken reply by id when a replayed reply opens with the same words", async () => {
    const { store, bot, threadId, prompts, react, turn, replay } = chat();
    const train = store.appendMessage(threadId, { role: "bot", kind: "text", text: "Here is the cheapest way to reach the coast: take the train" });
    const ferry = store.appendMessage(threadId, { role: "bot", kind: "text", text: "Here is the cheapest way to reach the coast: take the ferry" });
    const marked = store.toggleReaction(threadId, ferry.id, "👎", "user")!;
    turn("ok");
    // compaction covered train: the replay holds the summary and ferry with its mark
    replay([{ text: "[summary of earlier turns]" }, { text: transcriptText(marked, new Map([[marked.id, marked]]), "User").text }]);
    await react("👎", train.id);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain(`On “${train.text}”: ${THUMBS_DOWN_LINE}`);
    expect(store.taskByThread(bot.id, threadId)?.reactionsDelivered).toContain(`${train.id} user 👎`);
  });

  it("keeps the woken thumbs-down and its reply in the prompt past many newer marks", async () => {
    const { store, bot, threadId, prompts, react, reply } = chat();
    for (let i = 0; i < 12; i++) {
      const newer = store.appendMessage(threadId, { role: "bot", kind: "text", text: `Newer answer ${i}` });
      store.toggleReaction(threadId, newer.id, "👍", "user");
    }
    await react("👎");
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain(`On “${reply.text}”: ${THUMBS_DOWN_LINE}`);
    const delivered = new Set(store.taskByThread(bot.id, threadId)?.reactionsDelivered);
    expect(delivered.has(`${reply.id} user 👎`)).toBe(true);
  });

  it("starts nothing for a stale mark on a reply off the shown branch", async () => {
    const { store, threadId, ask, wake, react } = chat();
    store.appendMessage(threadId, { role: "bot", kind: "text", text: "A regenerated plan", parentId: ask.id });
    await react("👎");
    expect(wake).not.toHaveBeenCalled();
  });

  it.each(["👍", "❤️", "🔥", "😂"])("starts no turn for %s", async (emoji) => {
    const { wake, react } = chat();
    await react(emoji);
    await react(emoji);
    expect(wake).not.toHaveBeenCalled();
  });

  it("leaves a busy bot alone and rides the next user turn once", async () => {
    const { wake, react, turn } = chat({ busy: true });
    await react("👎");
    expect(wake).not.toHaveBeenCalled();
    expect(turn("next").split(THUMBS_DOWN_LINE)).toHaveLength(2);
    expect(turn("after")).not.toContain(THUMBS_DOWN_LINE);
  });

  it("gives a group's notes chat the base guidance: the system prompt reads the wake's own check", () => {
    const { store, bot, threadId } = chat({ notes: true });
    expect(readFileSync(new URL("./index.ts", import.meta.url), "utf8")).toContain("reactionSystemGuidance(wakesOnThumbsDown(bot, threadId, notOwnerChats()))");
    expect(wakesOnThumbsDown(store.bot(bot.id)!, threadId, new Set())).toBe(false);
  });

  it.each([{ group: true }, { notes: true }])("leaves rooms and a group's notes chat alone: %o", async (kind) => {
    const { wake, react } = chat(kind);
    await react("👎");
    expect(wake).not.toHaveBeenCalled();
  });

  it("leaves a joined room's task thread alone while another chat is selected", async () => {
    try {
      const { store, bot, threadId, wake, react } = chat({ roomTask: true });
      expect(store.bot(bot.id)?.threadId).not.toBe(threadId);
      await react("👎");
      expect(wake).not.toHaveBeenCalled();
    } finally {
      closeJoinedDb();
    }
  });

  it("keeps the base thumbs-down wording in rooms; only the 1:1 asks once", () => {
    const { store, threadId } = chat({ group: true });
    const row = store.activePath(threadId).at(-1)!;
    const marked = store.toggleReaction(threadId, row.id, "👎", "user")!;
    const replayed = transcriptText(marked, new Map([[marked.id, marked]]), "User", true).text;
    expect(replayed).toContain("👎 User — reject/negative");
    expect(replayed).not.toContain("ask once");
    expect(reactionSystemGuidance()).toContain("👎 as reject/negative");
    expect(reactionSystemGuidance()).not.toContain("ask once");
    expect(reactionSystemGuidance(true)).toContain("ask once, in one short line, what to change");
  });
});
