import { describe, expect, it, vi } from "vitest";

import { closeGroupArchive, groupTaskTicket, showGroupTask } from "@/lib/group-archive";
import { joinedSelection } from "@/lib/team-rooms";
import { isTaskRecoveryVisible } from "@/lib/task-recovery";
import { paneWorkerRuns } from "@/lib/worker-runs-held";
import { openQuestions, pinnedQuestion } from "@/lib/open-question";
import { turnPresenceWaiting } from "@/lib/send-accept";
import {
  autoSpeaks,
  buzzOnReply,
  configStatusFromFrame,
  formatDateTime,
  formatTime,
  initialState,
  loadSnapshotBoundary,
  openNotificationTarget,
  reducer,
  switchToNotificationThread,
  terminalAttentionCount,
  terminalAttentionForBot,
  terminalAttentionKey,
  shouldClearSelectedUnread,
  visibleNotificationThread,
  visibleMessages,
  type Action,
  type AppState,
  type Bot,
  type Group,
  type InstanceInfo,
  type Message,
  type TaskResumePacket,
} from "./store";
import { missingRow } from "./row-places";
import { openLiveEvents, type LiveEventSourceLike, type LiveEventsPlatform } from "../lib/live-events";
import { botClears, groupClears } from "../../server/wire-clears.ts";

it("tool detail reaches the client store through message frames unchanged", async () => {
  const { buildToolDetail } = await import("../../shared/tool-detail.ts");
  const { redactSecretsInText } = await import("../../server/redact.ts");
  const detail = buildToolDetail({ input: "echo hi", output: "hi" }, redactSecretsInText);
  const group: Group = { id: "g1", threadId: "t1", name: "room", memberIds: [], defaultResponder: { kind: "everyone" }, bulletin: "", unread: false, messages: [], createdAt: 1 };
  const row: Message = { id: "m1", role: "bot", kind: "activity", at: 1, tool: { name: "Bash", ok: true, detail } };
  const added = reducer({ ...initialState, groups: [group] }, { type: "messageAdded", threadId: "t1", message: row });
  const updated = { ...row, tool: { ...row.tool!, durationMs: 12 } };
  const patched = reducer(added, { type: "messagePatched", threadId: "t1", message: updated });
  expect(patched.groups[0].messages).toEqual([updated]);
  expect(patched.groups[0].messages[0].tool?.detail).toEqual(detail);
});

type SnapshotFrame =
  | { kind: "hello"; resumed: boolean; cursor: string }
  | { kind: "message"; threadId: string; message: { id: string } };

class SnapshotEventSource implements LiveEventSourceLike {
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId?: string }) => void) | null = null;
  close = vi.fn();

  constructor(readonly url: string) {}

  message(frame: SnapshotFrame, lastEventId = "") {
    this.onmessage?.({ data: JSON.stringify(frame), lastEventId });
  }
}

describe("replacement snapshot boundary", () => {
  it("flushes bot frames without reconnecting when a peripheral snapshot fails", async () => {
    const sources: SnapshotEventSource[] = [];
    const applied: unknown[] = [];
    const pending: unknown[] = [];
    const scheduleRetry = vi.fn();
    let hydrated = false;
    const platform: LiveEventsPlatform = {
      createEventSource: (url) => {
        const source = new SnapshotEventSource(url);
        sources.push(source);
        return source;
      },
      isOnline: () => true,
      isVisible: () => true,
      now: Date.now,
    };
    const stop = openLiveEvents(
      {
        onSnapshotRequired: async () => {
          const chatReady = await loadSnapshotBoundary(
            async () => {},
            [{ key: "routines", load: async () => Promise.reject(new Error("routines unavailable")) }],
            (part, error) => scheduleRetry(part.key, error),
          );
          if (chatReady) {
            hydrated = true;
            applied.push(...pending.splice(0));
          }
          return chatReady;
        },
        onFrame: (frame) => {
          if (hydrated) applied.push(frame);
          else pending.push(frame);
        },
        retryMinMs: 1,
        retryMaxMs: 1,
      },
      platform,
    );

    sources[0]!.message({ kind: "hello", resumed: false, cursor: "stream00:4" });
    sources[0]!.message(
      { kind: "message", threadId: "bot-thread", message: { id: "user-1" } },
      "stream00:5",
    );
    await vi.waitFor(() => expect(applied).toHaveLength(1));

    expect(applied).toEqual([
      { kind: "message", threadId: "bot-thread", message: { id: "user-1" } },
    ]);
    expect(scheduleRetry).toHaveBeenCalledWith("routines", expect.any(Error));
    expect(sources).toHaveLength(1);
    expect(sources[0]!.close).not.toHaveBeenCalled();
    stop();
  });
});

describe("notification routing", () => {
  const bots = [{ id: "bot-1", threadId: "main-thread", tasks: [{ threadId: "detached-thread" }] }];
  const groups = [{
    id: "room-1",
    threadId: "room-thread",
    tasks: [
      { threadId: "room-thread", title: "Current", createdAt: 1 },
      { threadId: "older-room-thread", title: "Older", createdAt: 0 },
    ],
  }];

  it("closes whatever stands over the chat, also when that chat is already selected", () => {
    let state: AppState = { ...initialState, bots: bots as never, selectedId: "bot-1", appSettingsOpen: true, pluginsOpen: true, createBotOpen: true };

    openNotificationTarget((action) => { state = reducer(state, action); }, { botId: "bot-1", threadId: "main-thread" }, { bots, groups, hydrated: true }, true);

    expect([state.appSettingsOpen, state.pluginsOpen, state.createBotOpen]).toEqual([false, false, false]);
    expect(state.revealed).toBe(1);
  });

  it("selects the bot and switches to the notification's exact task", () => {
    const dispatch = vi.fn();

    openNotificationTarget(dispatch, { botId: "bot-1", threadId: "detached-thread" }, { bots, groups, hydrated: true });

    expect(dispatch.mock.calls.map(([action]) => action)).toEqual([
      { type: "select", id: "bot-1", reveal: true },
      { type: "switchTask", botId: "bot-1", threadId: "detached-thread" },
    ]);
  });

  it("opens the room when the thread is a group's — never a bot task switch that would 404", () => {
    // room approval/question notifications carry the asker bot with the
    // GROUP's thread id; the exact destination is the room itself
    const dispatch = vi.fn();

    openNotificationTarget(dispatch, { botId: "bot-1", threadId: "room-thread" }, { bots, groups, hydrated: true });

    expect(dispatch.mock.calls.map(([action]) => action)).toEqual([
      { type: "select", id: "room-1", reveal: true },
      { type: "notificationSwitchPending", target: { botId: "bot-1", threadId: "room-thread" } },
    ]);
  });

  it.each(["room-thread", "older-room-thread"])("routes a tap on %s by the room task on screen", threadId => {
    const dispatch = vi.fn();
    const archive = { ...groups[0]!, threadId: "older-room-thread", hosted: { roomId: "shared" }, messages: [] } as unknown as Group;
    showGroupTask(archive, dispatch, groupTaskTicket());
    try {
      openNotificationTarget(dispatch, { botId: "bot-1", threadId }, { bots, groups, hydrated: true }, false, "room-thread");
      const actions = dispatch.mock.calls.map(([action]) => action.type);
      if (threadId === archive.threadId) expect(actions).toEqual([]);
      else expect(actions).toContain("select");
    } finally { closeGroupArchive(); }
  });

  it("leaves the open joined room in place", () => {
    const dispatch = vi.fn();
    const threadId = joinedSelection("shared");
    openNotificationTarget(dispatch, { botId: "bot-1", threadId }, { bots, groups, hydrated: true }, false, threadId);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("opens the room and restores the exact inactive channel task", () => {
    const dispatch = vi.fn();

    openNotificationTarget(dispatch, { botId: "bot-1", threadId: "older-room-thread" }, { bots, groups, hydrated: true });

    expect(dispatch.mock.calls.map(([action]) => action)).toEqual([
      { type: "select", id: "room-1", reveal: true },
      { type: "switchGroupTask", groupId: "room-1", threadId: "older-room-thread" },
    ]);
  });

  it("checks a new task missing on the waking phone against the next list", () => {
    const dispatch = vi.fn();
    const target = { botId: "bot-1", threadId: "new-task" };
    openNotificationTarget(dispatch, target, { bots, groups, hydrated: true });
    expect(dispatch).toHaveBeenCalledWith({ type: "notificationSwitchPending", target });
  });

  it("lands on a plain bot select for a thread it cannot place, not an error", () => {
    const dispatch = vi.fn();

    openNotificationTarget(dispatch, { botId: "bot-1", threadId: "deleted-task-thread" }, { bots, groups, hydrated: true }, true);

    expect(dispatch.mock.calls.map(([action]) => action)).toEqual([{ type: "select", id: "bot-1", reveal: true }]);
  });

  it("skips the transcript switch when the bot's notification thread is already active", () => {
    const dispatch = vi.fn();

    openNotificationTarget(dispatch, { botId: "bot-1", threadId: "main-thread" }, { bots, groups, hydrated: true }, true);

    expect(dispatch.mock.calls.map(([action]) => action)).toEqual([{ type: "select", id: "bot-1", reveal: true }]);
  });

  it("checks a warm tap against the resumed chat before switching", () => {
    const dispatch = vi.fn();
    const target = { botId: "bot-1", threadId: "main-thread" };
    openNotificationTarget(dispatch, target, { bots, groups, hydrated: true }, false, target.threadId);
    expect(dispatch.mock.calls.map(([action]) => action)).toEqual([{ type: "notificationSwitchPending", target }]);
    dispatch.mockClear();
    switchToNotificationThread(dispatch, target, { bots, groups });
    expect(dispatch).not.toHaveBeenCalled();
    const moved = [{ id: target.botId, threadId: "detached-thread", tasks: [{ threadId: target.threadId }] }];
    switchToNotificationThread(dispatch, target, { bots: moved, groups });
    expect(dispatch).toHaveBeenCalledWith({ type: "switchTask", ...target });
  });

  it("selects from a cached snapshot but switches only on fresh state", () => {
    const dispatch = vi.fn();
    const target = { botId: "bot-1", threadId: "main-thread" };

    openNotificationTarget(dispatch, target, { bots, groups, hydrated: false });
    expect(dispatch.mock.calls.map(([action]) => action)).toEqual([
      { type: "select", id: "bot-1", reveal: true },
      { type: "notificationSwitchPending", target },
    ]);

    dispatch.mockClear();
    const fresh = [{ id: "bot-1", threadId: "detached-thread", tasks: [{ threadId: "main-thread" }] }];
    switchToNotificationThread(dispatch, target, { bots: fresh, groups });
    expect(dispatch.mock.calls.map(([action]) => action)).toEqual([
      { type: "switchTask", botId: "bot-1", threadId: "main-thread" },
    ]);

    dispatch.mockClear();
    switchToNotificationThread(dispatch, target, { bots, groups });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("selects a room from a cached snapshot but switches only on fresh state", () => {
    const dispatch = vi.fn();
    const target = { botId: "bot-1", threadId: "room-thread" };

    openNotificationTarget(dispatch, target, { bots, groups, hydrated: false });
    expect(dispatch.mock.calls.map(([action]) => action)).toEqual([
      { type: "select", id: "room-1", reveal: true },
      { type: "notificationSwitchPending", target },
    ]);

    dispatch.mockClear();
    const fresh = [{ ...groups[0]!, threadId: "older-room-thread" }];
    switchToNotificationThread(dispatch, target, { bots, groups: fresh });
    expect(dispatch.mock.calls.map(([action]) => action)).toEqual([
      { type: "switchGroupTask", groupId: "room-1", threadId: "room-thread" },
    ]);

    dispatch.mockClear();
    switchToNotificationThread(dispatch, target, { bots, groups });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("identifies only the exact chat thread currently on screen", () => {
    expect(visibleNotificationThread({
      selectedId: "bot-1",
      bots,
      groups,
    })).toBe("main-thread");
    expect(visibleNotificationThread({
      selectedId: "room-1",
      bots,
      groups,
    })).toBe("room-thread");
  });

  it("clears unread only when that exact conversation is visible", () => {
    const owner = { id: "bot-1", unread: true };
    const visible = { ...initialState, selectedId: "bot-1" };
    expect(shouldClearSelectedUnread(visible, owner, true)).toBe(true);
    expect(shouldClearSelectedUnread({ ...visible, selectedId: "room-1" }, owner, true)).toBe(false);
    expect(shouldClearSelectedUnread({ ...visible, workspaceOpen: true }, owner, true)).toBe(false);
    expect(shouldClearSelectedUnread(visible, { ...owner, unread: false }, true)).toBe(false);
  });

  it("does not clear unread on a window that is hidden or unfocused, even with the chat on screen", () => {
    const owner = { id: "bot-1", unread: true };
    const visible = { ...initialState, selectedId: "bot-1" };
    expect(shouldClearSelectedUnread(visible, owner, false)).toBe(false);
  });

  const coveredBot = {
    id: "bot-1",
    threadId: "t1",
    name: "Echo",
    title: "",
    description: "",
    notifications: true,
    color: "green",
    unread: true,
    modelSelection: { instanceId: "x", model: "y" },
    messages: [],
  } satisfies Bot;

  const coveredRoom = {
    id: "room-1",
    threadId: "room-thread",
    name: "Case Lab",
    memberIds: [],
    defaultResponder: { kind: "everyone" },
    bulletin: "",
    unread: true,
    createdAt: 1,
    messages: [],
  } satisfies Group;

  it("clears the badge when a workspace closes over the visible chat", () => {
    const open = { ...initialState, bots: [coveredBot], selectedId: "bot-1", workspaceOpen: true };
    expect(reducer(reducer(open, { type: "setWorkspaceOpen", open: false }), { type: "windowActivated" }).bots[0]?.unread).toBe(false);
    const room = { ...initialState, groups: [coveredRoom], selectedId: "room-1", workspaceOpen: true };
    expect(reducer(reducer(room, { type: "setWorkspaceOpen", open: false }), { type: "windowActivated" }).groups[0]?.unread).toBe(false);
  });

  it("keeps the badge when the covered conversation is reselected", () => {
    const open = { ...initialState, bots: [coveredBot], selectedId: "bot-1", workspaceOpen: true };
    expect(reducer(open, { type: "select", id: "bot-1" }).bots[0]?.unread).toBe(true);
    expect(reducer({ ...open, workspaceOpen: false }, { type: "select", id: "bot-1" }).bots[0]?.unread).toBe(false);
  });

  it("clears the badge when the window regains focus over the visible chat", () => {
    const visible = { ...initialState, bots: [coveredBot], selectedId: "bot-1", workspaceOpen: false };
    expect(reducer(visible, { type: "windowActivated" }).bots[0]?.unread).toBe(false);
    const room = { ...initialState, groups: [coveredRoom], selectedId: "room-1", workspaceOpen: false };
    expect(reducer(room, { type: "windowActivated" }).groups[0]?.unread).toBe(false);
  });

  it("keeps the same state on focus regain when nothing on screen is unread", () => {
    const read = { ...initialState, bots: [{ ...coveredBot, unread: false }], selectedId: "bot-1", workspaceOpen: false };
    expect(reducer(read, { type: "windowActivated" })).toBe(read);
    expect(reducer(read, { type: "connected", value: read.connected })).toBe(read);
  });

  it("leaves the badge alone on focus regain when the chat is covered or not on screen", () => {
    const covered = { ...initialState, bots: [coveredBot], selectedId: "bot-1", workspaceOpen: true };
    expect(reducer(covered, { type: "windowActivated" }).bots[0]?.unread).toBe(true);
  });
});

describe("terminal attention state", () => {
  const bot = {
    id: "bot-1",
    threadId: "thread-1",
    name: "Echo",
    title: "",
    description: "",
    notifications: true,
    color: "green",
    unread: false,
    modelSelection: { instanceId: "x", model: "y" },
    messages: [],
  } satisfies Bot;

  const mark = (state: typeof initialState, sessionId: string, reason: "bell" | "exit" | "error", receivedAt: number) =>
    reducer(state, { type: "markTerminalAttention", botId: bot.id, sessionId, reason, receivedAt });

  it("stores PTY attention without changing durable chat unread", () => {
    const marked = mark({ ...initialState, bots: [bot] }, "session-1", "bell", 10);

    expect(marked.bots[0]?.unread).toBe(false);
    expect(marked.terminalAttention[terminalAttentionKey(bot.id, "session-1")]).toEqual({
      botId: bot.id,
      sessionId: "session-1",
      reason: "bell",
      receivedAt: 10,
    });
    expect(terminalAttentionCount(marked.terminalAttention)).toBe(1);
  });

  it("dedupes a pending session while allowing a rearmed session after acknowledgement", () => {
    const marked = mark({ ...initialState, bots: [bot] }, "session-1", "bell", 10);
    expect(mark(marked, "session-1", "bell", 11)).toBe(marked);

    const acknowledged = reducer(marked, { type: "ackTerminalAttention", botId: bot.id, sessionId: "session-1" });
    expect(terminalAttentionCount(acknowledged.terminalAttention)).toBe(0);
    const rearmed = mark(acknowledged, "session-1", "bell", 12);
    expect(rearmed.terminalAttention[terminalAttentionKey(bot.id, "session-1")]).toMatchObject({ receivedAt: 12 });
  });

  it("acks only the exact session and reports the newest pending session for a bot", () => {
    const first = mark({ ...initialState, bots: [bot] }, "session-1", "bell", 10);
    const second = mark(first, "session-2", "error", 20);
    expect(terminalAttentionForBot(second.terminalAttention, bot.id)).toMatchObject({
      sessionId: "session-2",
      reason: "error",
    });

    const afterOldAck = reducer(second, { type: "ackTerminalAttention", botId: bot.id, sessionId: "session-1" });
    expect(terminalAttentionCount(afterOldAck.terminalAttention)).toBe(1);
    expect(terminalAttentionForBot(afterOldAck.terminalAttention, bot.id)?.sessionId).toBe("session-2");
  });

  it("counts every pending session across bots", () => {
    const otherBot = { ...bot, id: "bot-2", threadId: "thread-2" };
    const state = { ...initialState, bots: [bot, otherBot] };
    const first = reducer(state, { type: "markTerminalAttention", botId: bot.id, sessionId: "session-1", reason: "bell", receivedAt: 10 });
    const second = reducer(first, { type: "markTerminalAttention", botId: bot.id, sessionId: "session-2", reason: "exit", receivedAt: 20 });
    const third = reducer(second, { type: "markTerminalAttention", botId: otherBot.id, sessionId: "session-3", reason: "error", receivedAt: 30 });
    expect(terminalAttentionCount(third.terminalAttention)).toBe(3);
  });

  it("keeps terminal attention pending while switching bots", () => {
    const otherBot = { ...bot, id: "bot-2", threadId: "thread-2" };
    const marked = mark({ ...initialState, bots: [bot, otherBot] }, "session-1", "bell", 10);
    const switched = reducer(marked, { type: "select", id: otherBot.id });
    expect(switched.terminalAttention[terminalAttentionKey(bot.id, "session-1")]).toBeDefined();
  });

  it("drops attention for deleted bots", () => {
    const marked = mark({ ...initialState, bots: [bot] }, "session-1", "exit", 10);
    const deleted = reducer(marked, { type: "deleteBot", botId: bot.id });
    expect(deleted.terminalAttention).toEqual({});
  });

  it("is a no-op acking a session with no pending attention", () => {
    const state = { ...initialState, bots: [bot] };
    expect(reducer(state, { type: "ackTerminalAttention", botId: bot.id, sessionId: "session-1" })).toBe(state);
  });
});

describe("config status frames", () => {
  it("keeps the room turn timeout with the existing config fields", () => {
    expect(
      configStatusFromFrame({
        xai: { configured: true },
        gemini: { configured: true },
        composio: { configured: true, mode: "managed" },
        box: { configured: false },
        vps: { configured: true, sshAlias: "homelab" },
        rooms: { turnTimeoutMinutes: 20 },
        localVm: { mode: "per-bot", maxInstances: 3 },
        tts: { configured: true, ready: true, voice: "Ada" },
        profile: { name: "Ian", email: "ian@example.test" },
        features: { modelDial: true },
      }),
    ).toEqual({
      xai: { configured: true },
      gemini: { configured: true },
      composio: { configured: true, mode: "managed" },
      box: { configured: false },
      vps: { configured: true, sshAlias: "homelab" },
      rooms: { turnTimeoutMinutes: 20 },
      localVm: { mode: "per-bot", maxInstances: 3 },
      tts: { configured: true, ready: true, voice: "Ada" },
      profile: { name: "Ian", email: "ian@example.test" },
      features: { modelDial: true },
    });
  });
});

describe("onboarding quiz", () => {
  const quizCard = {
    title: "What do you mostly want help with?",
    subtitle: "Pick whatever's closest; we can always expand from there.",
    options: ["Work & projects"],
  };
  const bot = {
    id: "echo",
    threadId: "t1",
    name: "Echo",
    title: "",
    description: "",
    notifications: true,
    color: "green",
    unread: false,
    modelSelection: { instanceId: "x", model: "y" },
    messages: [
      { id: "g", role: "bot", kind: "text", text: "Hey", at: 1 },
      { id: "q", role: "bot", kind: "options", card: quizCard, at: 2 },
    ],
    activeLeafId: "q",
  } satisfies Bot;

  it("hides the quiz as soon as the person sends a message", () => {
    const state = { ...initialState, bots: [bot], selectedId: bot.id };
    const next = reducer(state, { type: "send", botId: bot.id, text: "Hi bro" });
    expect(next.bots[0]?.messages.find((message) => message.id === "q")?.card?.dismissed).toBe(true);
  });

  it("hides the quiz when they pick an option", () => {
    const state = { ...initialState, bots: [bot], selectedId: bot.id };
    const next = reducer(state, { type: "answerCard", botId: bot.id, messageId: "q", answer: "Work & projects" });
    expect(next.bots[0]?.messages.find((message) => message.id === "q")?.card).toMatchObject({
      answered: "Work & projects",
      dismissed: true,
    });
  });

  it("hides the quiz when they ignore it", () => {
    const state = { ...initialState, bots: [bot], selectedId: bot.id };
    const next = reducer(state, { type: "dismissCard", botId: bot.id, messageId: "q" });
    expect(next.bots[0]?.messages.find((message) => message.id === "q")?.card?.dismissed).toBe(true);
  });

  it("leaves a live permission card in place", () => {
    const askBot: Bot = {
      ...bot,
      messages: [
        ...bot.messages,
        {
          id: "ask",
          role: "bot",
          kind: "options",
          card: {
            title: "Approval needed",
            subtitle: "rm",
            options: ["Allow", "Deny"],
            requestId: "r1",
            tool: "Bash",
          },
          at: 3,
        },
      ],
      activeLeafId: "ask",
    };
    const state = { ...initialState, bots: [askBot], selectedId: askBot.id };
    const next = reducer(state, { type: "send", botId: askBot.id, text: "ok" });
    expect(next.bots[0]?.messages.find((message) => message.id === "ask")?.card?.dismissed).toBeUndefined();
    expect(next.bots[0]?.messages.find((message) => message.id === "q")?.card?.dismissed).toBe(true);
  });

  it("settles a tapped ask_user question as answered, never dismissed, and a send leaves it to the derivation", () => {
    const askCard = { title: "Your bot has a question", subtitle: "Prod?", options: ["Prod"], askUser: true as const };
    const askBot: Bot = {
      ...bot,
      messages: [...bot.messages, { id: "ask", role: "bot", kind: "options", card: askCard, at: 3 }],
      activeLeafId: "ask",
    };
    const state = { ...initialState, bots: [askBot], selectedId: askBot.id };
    const tapped = reducer(state, { type: "answerCard", botId: askBot.id, messageId: "ask", answer: "Prod" });
    expect(tapped.bots[0]?.messages.find((message) => message.id === "ask")?.card).toMatchObject({ answered: "Prod" });
    expect(tapped.bots[0]?.messages.find((message) => message.id === "ask")?.card?.dismissed).toBeUndefined();
    const sent = reducer(state, { type: "send", botId: askBot.id, text: "Prod" });
    expect(sent.bots[0]?.messages.find((message) => message.id === "ask")?.card?.dismissed).toBeUndefined();
    expect(sent.bots[0]?.messages.find((message) => message.id === "q")?.card?.dismissed).toBe(true);
  });

  it("settles a room member's question on its linked send or dismissal", () => {
    const group = {
      id: "room", threadId: "room-thread", name: "Room", memberIds: [], bulletin: "",
      defaultResponder: { kind: "everyone" as const }, unread: false, createdAt: 1,
      messages: [{ id: "ask", role: "bot" as const, kind: "options" as const, at: 1, card: { title: "Q", subtitle: "Prod?", options: [], askUser: true as const } }],
    };
    const state = { ...initialState, groups: [group] };
    const tapped = reducer(state, { type: "answerGroupCard", groupId: "room", messageId: "ask", answer: "Prod" });
    expect(openQuestions(tapped.groups[0]!)).toHaveLength(1);
    const answered = reducer(tapped, { type: "messageAdded", threadId: group.threadId, message: {
      id: "answer", at: 2, role: "user", kind: "text", text: "Prod", answersCard: "ask",
    } });
    expect(openQuestions(answered.groups[0]!)).toEqual([]);
    const dismissed = reducer(state, { type: "dismissGroupCard", groupId: "room", messageId: "ask" });
    expect(dismissed.groups[0]?.messages[0]?.card?.dismissed).toBe(true);
  });
});

describe("deleting the open group", () => {
  it("lands on a bot that is not archived", () => {
    const bots = [{ id: "old", hidden: true }, { id: "live" }] as unknown as Bot[];
    const groups = [{ id: "room", threadId: "room-thread", memberIds: [], messages: [] }] as unknown as Group[];
    const next = reducer({ ...initialState, bots, groups, selectedId: "room" }, { type: "groupDeleted", groupId: "room" });
    expect(next.selectedId).toBe("live");
  });
});

describe("cross-client bot creation", () => {
  it("adds an announced bot before its greeting frames arrive", () => {
    const announced = {
      id: "phone-bot",
      threadId: "phone-thread",
      name: "Scout",
      title: "",
      description: "",
      notifications: true,
      color: "green",
      unread: false,
      modelSelection: { instanceId: "codex", model: "default" },
    } satisfies Omit<Bot, "messages">;

    const added = reducer(initialState, { type: "botPatched", bot: announced });

    expect(added.bots).toEqual([{ ...announced, messages: [] }]);

    const greeting = {
      id: "greeting",
      role: "bot",
      kind: "text",
      text: "Hey — I'm Scout. Nice to meet you.",
      at: 2,
    } satisfies Message;
    const greeted = reducer(added, {
      type: "messageAdded",
      threadId: announced.threadId,
      message: greeting,
    });

    expect(greeted.bots[0]?.messages).toEqual([greeting]);
  });
});

describe("task recovery state", () => {
  it("folds a live task packet into only its owning task", () => {
    const bot = {
      id: "echo",
      threadId: "t1",
      name: "Echo",
      title: "",
      description: "",
      notifications: true,
      color: "green",
      unread: false,
      modelSelection: { instanceId: "x", model: "y" },
      messages: [],
      tasks: [
        { threadId: "t1", title: "Current", createdAt: 1 },
        { threadId: "t2", title: "Other", createdAt: 2 },
      ],
    } satisfies Bot;
    const packet = {
      v: 1,
      threadId: "t1",
      botId: bot.id,
      goal: "Publish the brief",
      plan: [{ step: "Verify citations", status: "active" }],
      completed: [],
      evidence: [],
      artifacts: [],
      blockers: [],
      nextAction: "Verify citations",
      updatedAt: 100,
      updatedBy: "harness",
      flushReason: "crash",
      turnsAtWrite: 2,
    } satisfies TaskResumePacket;

    const next = reducer({ ...initialState, bots: [bot] }, { type: "taskPacket", threadId: "t1", packet });

    expect(next.bots[0]?.tasks?.find((task) => task.threadId === "t1")?.taskState).toEqual(packet);
    expect(next.bots[0]?.tasks?.find((task) => task.threadId === "t2")?.taskState).toBeUndefined();
  });

  it("shows recovery after a stop flush once the bot goes idle", () => {
    const bot = {
      id: "echo",
      threadId: "t1",
      name: "Echo",
      title: "",
      description: "",
      notifications: true,
      color: "green",
      unread: false,
      busy: true,
      activity: "working",
      modelSelection: { instanceId: "x", model: "y" },
      messages: [],
      tasks: [{ threadId: "t1", title: "Current", createdAt: 1 }],
    } satisfies Bot;
    const packet = {
      v: 1,
      threadId: "t1",
      botId: bot.id,
      goal: "Publish the brief",
      plan: [{ step: "Verify citations", status: "active" }],
      completed: [],
      evidence: [],
      artifacts: [],
      blockers: [],
      nextAction: "Verify citations",
      updatedAt: 100,
      updatedBy: "harness",
      flushReason: "stop",
      turnsAtWrite: 2,
    } satisfies TaskResumePacket;

    const flushed = reducer({ ...initialState, bots: [bot] }, { type: "taskPacket", threadId: "t1", packet });
    const flushedBot = flushed.bots[0]!;
    expect(isTaskRecoveryVisible(flushedBot.tasks?.[0]?.taskState, flushedBot.busy)).toBe(false);

    const idle = reducer(flushed, {
      type: "botPatched",
      bot: { ...flushedBot, busy: false, activity: "idle" },
    });
    const idleBot = idle.bots[0]!;
    expect(isTaskRecoveryVisible(idleBot.tasks?.[0]?.taskState, idleBot.busy)).toBe(true);
    expect(idleBot.tasks?.[0]?.taskState?.flushReason).toBe("stop");
  });

  it("folds a room stop packet onto the channel task and shows recovery once idle", () => {
    const group = {
      id: "two-bots",
      threadId: "room-1",
      name: "Two bots",
      memberIds: ["echo"],
      defaultResponder: { kind: "everyone" as const },
      bulletin: "",
      unread: false,
      createdAt: 1,
      busyBotId: "echo",
      working: true,
      messages: [],
      tasks: [{ threadId: "room-1", title: "Current", createdAt: 1 }],
    } satisfies Group;
    const packet = {
      v: 1,
      threadId: "room-1",
      botId: "echo",
      goal: "Publish the brief",
      plan: [{ step: "Verify citations", status: "active" }],
      completed: [],
      evidence: [],
      artifacts: [],
      blockers: [],
      nextAction: "Verify citations",
      updatedAt: 100,
      updatedBy: "harness",
      flushReason: "stop",
      turnsAtWrite: 1,
    } satisfies TaskResumePacket;

    const flushed = reducer({ ...initialState, groups: [group] }, { type: "taskPacket", threadId: "room-1", packet });
    const flushedRoom = flushed.groups[0]!;
    expect(flushedRoom.tasks?.find((task) => task.threadId === "room-1")?.taskState).toEqual(packet);
    expect(flushedRoom.taskState).toEqual(packet);
    expect(isTaskRecoveryVisible(flushedRoom.taskState, Boolean(flushedRoom.busyBotId))).toBe(false);

    const idle = reducer(flushed, {
      type: "groupPatched",
      group: { id: group.id, busyBotId: null, working: false },
    });
    const idleRoom = idle.groups[0]!;
    expect(isTaskRecoveryVisible(idleRoom.taskState, Boolean(idleRoom.busyBotId))).toBe(true);
    expect(idleRoom.taskState?.flushReason).toBe("stop");
  });

  it("keeps a dismissed recovery strip hidden for that packet across later paints", () => {
    const bot = {
      id: "echo",
      threadId: "t1",
      name: "Echo",
      title: "",
      description: "",
      notifications: true,
      color: "green",
      unread: false,
      modelSelection: { instanceId: "x", model: "y" },
      messages: [],
      tasks: [{
        threadId: "t1",
        title: "Current",
        createdAt: 1,
        taskState: {
          v: 1 as const,
          threadId: "t1",
          botId: "echo",
          goal: "Publish the brief",
          plan: [{ step: "Verify citations", status: "active" as const }],
          completed: [],
          evidence: [],
          artifacts: [],
          blockers: [],
          nextAction: "Verify citations",
          updatedAt: 200,
          updatedBy: "harness" as const,
          flushReason: "shutdown" as const,
          turnsAtWrite: 2,
        },
      }],
    } satisfies Bot;

    const dismissed = reducer({ ...initialState, bots: [bot] }, {
      type: "dismissTaskRecovery",
      botId: bot.id,
      threadId: "t1",
      updatedAt: 200,
      flushReason: "shutdown",
    });
    const packet = dismissed.bots[0]?.tasks?.[0]?.taskState;
    expect(isTaskRecoveryVisible(packet, false, dismissed.dismissedTaskRecovery["t1"])).toBe(false);

    const painted = reducer(dismissed, { type: "taskPacket", threadId: "t1", packet: packet! });
    expect(isTaskRecoveryVisible(
      painted.bots[0]?.tasks?.[0]?.taskState,
      false,
      painted.dismissedTaskRecovery["t1"],
    )).toBe(false);

    const stopped = reducer(painted, {
      type: "taskPacket",
      threadId: "t1",
      packet: { ...packet!, flushReason: "stop", updatedAt: 300 },
    });
    expect(isTaskRecoveryVisible(
      stopped.bots[0]?.tasks?.[0]?.taskState,
      false,
      stopped.dismissedTaskRecovery["t1"],
    )).toBe(true);
  });

  it("auto-dismisses a v1 completed shutdown leftover that still carries a stale nextAction", () => {
    const leftover = {
      v: 1 as const,
      threadId: "t1",
      botId: "echo",
      goal: "Publish the brief",
      plan: [
        { step: "Research", status: "done" as const },
        { step: "Draft", status: "done" as const },
        { step: "Citations", status: "done" as const },
        { step: "Publish", status: "done" as const },
      ],
      completed: [
        { note: "Research", at: 1 },
        { note: "Draft", at: 2 },
        { note: "Citations", at: 3 },
        { note: "Published the brief", at: 4 },
      ],
      evidence: [],
      artifacts: [],
      blockers: [],
      nextAction: "Publish the brief",
      updatedAt: 200,
      updatedBy: "harness" as const,
      flushReason: "shutdown" as const,
      turnsAtWrite: 4,
    };
    const bot = {
      id: "echo",
      threadId: "t1",
      name: "Echo",
      title: "",
      description: "",
      notifications: true,
      color: "green",
      unread: false,
      modelSelection: { instanceId: "x", model: "y" },
      messages: [],
      tasks: [{ threadId: "t1", title: "Current", createdAt: 1, taskState: leftover }],
    } satisfies Bot;

    const hydrated = reducer(initialState, {
      type: "hydrate",
      bots: [bot],
      groups: [],
      computerControl: {},
      sidebarOrder: { sectionOrder: [], itemOrder: {} },
    });
    expect(hydrated.dismissedTaskRecovery["t1"]).toEqual({
      updatedAt: 200,
      flushReason: "shutdown",
    });
    expect(isTaskRecoveryVisible(
      leftover,
      false,
      hydrated.dismissedTaskRecovery["t1"],
    )).toBe(false);
  });
});

describe("instance snapshot usage reports", () => {
  it("keeps Grok's latest report when a re-probe snapshot races a real message", () => {
    const report = {
      observedAt: "2026-09-17T10:00:00.000Z",
      windows: [{ id: "seven_day", usedPercent: 42, resetsAt: Date.parse("2026-09-24T10:00:00.000Z") }],
    };
    const grok = {
      instanceId: "grok",
      driverKind: "grokAgent",
      displayName: "Grok",
      snapshot: { state: "available" as const },
      models: { default: "grok-4.6", options: [] },
      rateLimits: report,
    } satisfies InstanceInfo;

    const next = reducer(
      { ...initialState, instances: [grok] },
      { type: "instances", instances: [{ ...grok, rateLimits: undefined }], preserveRateLimits: true },
    );

    expect(next.instances[0]?.rateLimits).toEqual(report);
  });

  it("clears a report when a fresh hydration has no usage data", () => {
    const report = {
      observedAt: "2026-09-17T10:00:00.000Z",
      windows: [{ id: "seven_day", usedPercent: 42, resetsAt: Date.parse("2026-09-24T10:00:00.000Z") }],
    };
    const grok = {
      instanceId: "grok",
      driverKind: "grokAgent",
      displayName: "Grok",
      snapshot: { state: "available" as const },
      models: { default: "grok-4.6", options: [] },
      rateLimits: report,
    } satisfies InstanceInfo;

    const next = reducer(
      { ...initialState, instances: [grok] },
      { type: "instances", instances: [{ ...grok, rateLimits: undefined }] },
    );

    expect(next.instances[0]?.rateLimits).toBeUndefined();
  });

  // Remote (phone-over-Tailscale) clients hydrate the same way a fresh tab
  // does: a plain GET /api/instances with no preserveRateLimits flag. This
  // proves that path keeps whatever rateLimits the server snapshot sent,
  // which is what the chat strip needs to render and be tappable.
  it("keeps rateLimits from a fresh /api/instances hydrate with no prior state", () => {
    const report = {
      observedAt: "2026-09-17T10:00:00.000Z",
      windows: [{ id: "five_hour", usedPercent: 12, resetsAt: Date.parse("2026-09-17T15:00:00.000Z") }],
    };
    const grok = {
      instanceId: "grok",
      driverKind: "grokAgent",
      displayName: "Grok",
      snapshot: { state: "available" as const },
      models: { default: "grok-4.6", options: [] },
      rateLimits: report,
    } satisfies InstanceInfo;

    const next = reducer(initialState, { type: "instances", instances: [grok] });

    expect(next.instances[0]?.rateLimits).toEqual(report);
  });
});

describe("job-first bot creation", () => {
  it("opens the sheet and closes it when the created bot arrives", () => {
    const opened = reducer(initialState, { type: "newBot" });
    expect(opened.createBotOpen).toBe(true);

    const bot = {
      id: "briefing-bot",
      threadId: "briefing-thread",
      name: "Scout",
      title: "Weekly competitor brief",
      description: "Keep a weekly competitor brief.",
      notifications: true,
      color: "green",
      unread: false,
      modelSelection: { mode: "automatic", instanceId: "first", model: "default" },
      messages: [],
    } satisfies Bot;
    const added = reducer(opened, { type: "botAdded", bot, focusComposer: true });

    expect(added.createBotOpen).toBe(false);
    expect(added.selectedId).toBe(bot.id);
    expect(added.composerFocusBotId).toBe(bot.id);
    expect(reducer(added, { type: "composerFocused", botId: "another-bot" })).toBe(added);
    expect(reducer(added, { type: "composerFocused", botId: bot.id }).composerFocusBotId).toBeNull();
    expect(reducer(opened, { type: "botAdded", bot }).composerFocusBotId).toBeNull();
  });

  it("keeps the current conversation when a bot is created from a group", () => {
    const state = { ...initialState, selectedId: "group-1" };
    const bot = {
      id: "group-bot",
      threadId: "group-thread",
      name: "Group bot",
      title: "Group helper",
      description: "",
      notifications: true,
      color: "green",
      unread: false,
      modelSelection: { mode: "automatic", instanceId: "first", model: "default" },
      messages: [],
    } satisfies Bot;
    const added = reducer(state, { type: "botAdded", bot, activate: false, focusComposer: false });

    expect(added.selectedId).toBe("group-1");
    expect(added.bots[0]?.id).toBe(bot.id);
  });

  it("allows a later create sheet to be cancelled", () => {
    expect(reducer({ ...initialState, createBotOpen: true }, { type: "closeCreateBot" }).createBotOpen).toBe(false);
  });
});

describe("mascot motion", () => {
  it("rests the mascot once its own motion beat ends", () => {
    const bot = {
      id: "bot-1",
      threadId: "thread-1",
      name: "Kite",
      title: "Kite",
      description: "",
      notifications: true,
      color: "green",
      unread: false,
      modelSelection: { mode: "automatic", instanceId: "first", model: "default" },
      messages: [],
    } satisfies Bot;
    const selected = reducer({ ...initialState, bots: [bot] }, { type: "select", id: bot.id });
    const motion = selected.mascotMotion!;
    expect(motion.kind).toBe("switch");

    expect(reducer(selected, { type: "mascotMotionDone", nonce: motion.nonce + 1 })).toBe(selected);
    expect(reducer(selected, { type: "mascotMotionDone", nonce: motion.nonce }).mascotMotion).toBeNull();
  });

  it("moves only the open chat's mascot, so another bot's tool step ends without a draw", () => {
    const kite = {
      id: "kite", threadId: "kite-thread", name: "Kite", title: "", description: "", notifications: true, color: "green", unread: false,
      modelSelection: { instanceId: "first", model: "default" }, messages: [],
    } satisfies Bot;
    const open = { ...initialState, bots: [kite, { ...kite, id: "wren", threadId: "wren-thread" }], selectedId: "wren" };
    const step = (threadId: string) => reducer(open, { type: "messageAdded", threadId, message: { id: "s", at: 1, role: "bot", kind: "activity", tool: { name: "Read", ok: true } } });
    expect(step("kite-thread").mascotMotion).toBeNull();
    expect(step("wren-thread").mascotMotion).toMatchObject({ botId: "wren", kind: "success" });
  });
});

describe("canonical message races", () => {
  it("does not rewind the active branch when POST repeats a user message after the reply", () => {
    const sent = {
      id: "sent",
      role: "user",
      kind: "text",
      text: "Ship it",
      at: 1,
      parentId: null,
    } satisfies Message;
    const reply = {
      id: "reply",
      role: "bot",
      kind: "text",
      text: "Done",
      at: 2,
      parentId: sent.id,
    } satisfies Message;
    const bot = {
      id: "race-bot",
      threadId: "race-thread",
      name: "Race",
      title: "",
      description: "",
      notifications: true,
      color: "green",
      unread: false,
      modelSelection: { instanceId: "codex", model: "default" },
      messages: [sent, reply],
      activeLeafId: reply.id,
    } satisfies Bot;
    const state = { ...initialState, bots: [bot] };

    const next = reducer(state, {
      type: "messageAdded",
      threadId: bot.threadId,
      message: sent,
    });

    expect(next).toBe(state);
    expect(next.bots[0]?.activeLeafId).toBe(reply.id);
    expect(next.bots[0]?.messages).toEqual([sent, reply]);
  });

  it("keeps an assistant reply visible when its SSE frame beats the user frame", () => {
    const user = {
      id: "late-user",
      role: "user",
      kind: "text",
      text: "hello",
      at: 1,
      parentId: null,
    } satisfies Message;
    const reply = {
      id: "late-reply",
      role: "bot",
      kind: "text",
      text: "Hi there",
      at: 2,
      parentId: user.id,
    } satisfies Message;
    const bot = {
      id: "late-bot",
      threadId: "late-thread",
      name: "Late",
      title: "",
      description: "",
      notifications: true,
      color: "green",
      unread: false,
      modelSelection: { instanceId: "codex", model: "default" },
      messages: [],
      activeLeafId: null,
    } satisfies Bot;
    const state = { ...initialState, bots: [bot] };

    const afterReply = reducer(state, { type: "messageAdded", threadId: bot.threadId, message: reply });
    const afterUser = reducer(afterReply, { type: "messageAdded", threadId: bot.threadId, message: user });

    expect(afterUser.bots[0]?.activeLeafId).toBe(reply.id);
    expect(afterUser.bots[0]?.messages).toEqual([reply, user]);
  });

  it("keeps the shown lines when another PC's row comes in, until the server names a new end", () => {
    const messages = [
      { id: "shared", role: "user", kind: "text", text: "one", at: 1, parentId: null },
      { id: "mine", role: "bot", kind: "text", text: "reply one", at: 2, parentId: "shared" },
    ] satisfies Message[];
    const bot: Bot = {
      id: "two-pc-bot", threadId: "two-pc-thread", name: "Two", title: "", description: "", notifications: true, color: "green",
      unread: false, modelSelection: { instanceId: "codex", model: "default" }, messages, activeLeafId: "mine",
    };
    const theirs: Message = { id: "theirs", role: "bot", kind: "text", text: "alarm", at: 3, parentId: "shared" };
    const added = reducer({ ...initialState, bots: [bot] }, { type: "messageAdded", threadId: bot.threadId, message: theirs, imported: true });
    expect(visibleMessages(added.bots[0]!).map((message) => message.id)).toEqual(["shared", "mine"]);
    const joined = reducer(added, { type: "messagePatched", threadId: bot.threadId, message: { ...theirs, parentId: "mine" } });
    const shown = reducer(joined, { type: "threadActive", threadId: bot.threadId, activeLeafId: "theirs" });
    expect(visibleMessages(shown.bots[0]!).map((message) => message.id)).toEqual(["shared", "mine", "theirs"]);
  });

  it("folds rapid user and assistant frames back into one canonical path", () => {
    const messages = [
      { id: "u1", role: "user", kind: "text", text: "one", at: 1, parentId: null },
      { id: "a1", role: "bot", kind: "text", text: "reply one", at: 2, parentId: "u1" },
      { id: "u2", role: "user", kind: "text", text: "two", at: 3, parentId: "a1" },
      { id: "a2", role: "bot", kind: "text", text: "reply two", at: 4, parentId: "u2" },
    ] satisfies Message[];
    const bot: Bot = {
      id: "rapid-bot",
      threadId: "rapid-thread",
      name: "Rapid",
      title: "",
      description: "",
      notifications: true,
      color: "green",
      unread: false,
      modelSelection: { instanceId: "codex", model: "default" },
      messages: [],
      activeLeafId: null,
    } satisfies Bot;
    const state = { ...initialState, bots: [bot] };
    const arrivalOrder: Message[] = [messages[1]!, messages[0]!, messages[3]!, messages[2]!];
    const folded = arrivalOrder.reduce(
      (next, message) => reducer(next, { type: "messageAdded", threadId: bot.threadId, message }),
      state,
    );

    expect(folded.bots[0]?.activeLeafId).toBe("a2");
    expect(folded.bots[0] && visibleMessages(folded.bots[0]).map((message) => message.id)).toEqual([
      "u1",
      "a1",
      "u2",
      "a2",
    ]);
  });

  it("bounds visible ancestry when a malformed frame contains a parent cycle", () => {
    expect(
      visibleMessages({
        activeLeafId: "cycle-a",
        messages: [
          { id: "cycle-u", role: "user", kind: "text", text: "one", at: 1, parentId: "cycle-a" },
          { id: "cycle-a", role: "bot", kind: "text", text: "two", at: 2, parentId: "cycle-u" },
        ],
      }),
    ).toEqual([
      expect.objectContaining({ id: "cycle-u" }),
      expect.objectContaining({ id: "cycle-a" }),
    ]);
  });
});

describe("section Chiefs", () => {
  const bot = (id: string, section: string, chiefOfStaff = false) => ({
    id,
    threadId: `thread-${id}`,
    name: id,
    title: "",
    description: "",
    notifications: true,
    color: "green" as const,
    unread: false,
    modelSelection: { instanceId: "codex", model: "default" },
    section,
    chiefOfStaff,
  });

  it("hands off only within the patched bot's section", () => {
    const workChief = bot("work-a", "Work", true);
    const workCandidate = bot("work-b", "Work");
    const personalChief = bot("personal", "Personal", true);
    const state = {
      ...initialState,
      bots: [workChief, workCandidate, personalChief].map((candidate) => ({ ...candidate, messages: [] })),
    };

    const next = reducer(state, {
      type: "botPatched",
      bot: { ...workCandidate, chiefOfStaff: true },
    });

    expect(next.bots.find((candidate) => candidate.id === workChief.id)?.chiefOfStaff).toBe(false);
    expect(next.bots.find((candidate) => candidate.id === workCandidate.id)?.chiefOfStaff).toBe(true);
    expect(next.bots.find((candidate) => candidate.id === personalChief.id)?.chiefOfStaff).toBe(true);
  });

  it("keeps other section Chiefs during an optimistic settings update", () => {
    const workChief = bot("work-a", "Work", true);
    const workCandidate = bot("work-b", "Work");
    const personalChief = bot("personal", "Personal", true);
    const state = {
      ...initialState,
      bots: [workChief, workCandidate, personalChief].map((candidate) => ({ ...candidate, messages: [] })),
    };

    const next = reducer(state, {
      type: "updateBot",
      botId: workCandidate.id,
      patch: { chiefOfStaff: true },
    });

    expect(next.bots.find((candidate) => candidate.id === workChief.id)?.chiefOfStaff).toBe(false);
    expect(next.bots.find((candidate) => candidate.id === workCandidate.id)?.chiefOfStaff).toBe(true);
    expect(next.bots.find((candidate) => candidate.id === personalChief.id)?.chiefOfStaff).toBe(true);
  });
});

describe("hydrate startup selection", () => {
  const bot = (id: string, chiefOfStaff = false) => ({
    id,
    threadId: `thread-${id}`,
    name: id,
    title: "",
    description: "",
    notifications: true,
    color: "green" as const,
    unread: false,
    modelSelection: { instanceId: "codex", model: "default" },
    chiefOfStaff,
    messages: [],
  });

  it("opens the chief of staff bot over server creation order", () => {
    const regular = bot("regular");
    const chief = bot("chief", true);
    const hydrated = reducer(initialState, {
      type: "hydrate",
      bots: [regular, chief],
      groups: [],
      computerControl: {},
      sidebarOrder: { sectionOrder: [], itemOrder: {} },
    });
    expect(hydrated.selectedId).toBe("chief");
  });

  it("falls back to the first item in saved sidebar order when there is no chief", () => {
    const a = bot("a");
    const b = bot("b");
    const hydrated = reducer(initialState, {
      type: "hydrate",
      bots: [a, b],
      groups: [],
      computerControl: {},
      sidebarOrder: {
        sectionOrder: ["unassigned"],
        itemOrder: { unassigned: ["bot:b", "bot:a"] },
      },
    });
    expect(hydrated.selectedId).toBe("b");
  });

  it("falls back to bots[0] with no saved order and no chief", () => {
    const a = bot("a");
    const b = bot("b");
    const hydrated = reducer(initialState, {
      type: "hydrate",
      bots: [a, b],
      groups: [],
      computerControl: {},
      sidebarOrder: { sectionOrder: [], itemOrder: {} },
    });
    expect(hydrated.selectedId).toBe("a");
  });

  it("keeps a previously selected bot that still exists", () => {
    const a = bot("a");
    const chief = bot("chief", true);
    const hydrated = reducer(
      { ...initialState, selectedId: "a" },
      {
        type: "hydrate",
        bots: [a, chief],
        groups: [],
        computerControl: {},
        sidebarOrder: { sectionOrder: [], itemOrder: {} },
      },
    );
    expect(hydrated.selectedId).toBe("a");
  });
});

describe("hydrated flag", () => {
  it("is false until the first hydrate action", () => {
    expect(initialState.hydrated).toBe(false);
  });

  it("flips true after hydrate", () => {
    const hydrated = reducer(initialState, {
      type: "hydrate",
      bots: [],
      groups: [],
      computerControl: {},
      sidebarOrder: { sectionOrder: [], itemOrder: {} },
    });
    expect(hydrated.hydrated).toBe(true);
  });
});

describe("bot details folder after Clear", () => {
  it("applies a null cwd from a complete bot frame so the field is private", () => {
    const bot = {
      id: "folder-bot",
      threadId: "t-folder",
      name: "Folder",
      title: "",
      description: "",
      notifications: false,
      color: "green",
      unread: false,
      modelSelection: { instanceId: "grok", model: "grok-4.6" },
      cwd: "/tmp/project",
    } satisfies Omit<Bot, "messages">;
    const withPin = reducer(initialState, { type: "botPatched", bot });
    expect(withPin.bots[0]?.cwd).toBe("/tmp/project");

    const cleared = reducer(withPin, {
      type: "botPatched",
      bot: { ...bot, cwd: null },
    });
    expect(cleared.bots[0]?.cwd).toBeNull();
  });
});

describe("fields cleared on another client", () => {
  const bot: Omit<Bot, "messages"> = {
    id: "b1",
    threadId: "t1",
    name: "Home",
    title: "",
    description: "",
    notifications: false,
    color: "green",
    unread: false,
    modelSelection: { instanceId: "grok", model: "grok-4.6" },
  };

  const room: Omit<Group, "messages"> = {
    id: "g1",
    threadId: "gt1",
    name: "Room",
    memberIds: ["b1"],
    defaultResponder: { kind: "member", botId: "b1" },
    bulletin: "",
    unread: false,
    createdAt: 1,
  };

  // what the other client receives: the record after the store dropped the field, through JSON
  const botFrame = ({ lastProjectCwd, ...shown }: Parameters<typeof botClears>[0] = {}): Bot =>
    JSON.parse(JSON.stringify({ ...bot, ...shown, ...botClears({ ...shown, lastProjectCwd }) }));
  const groupFrame = (shown: Parameters<typeof groupClears>[0] = {}): Group =>
    JSON.parse(JSON.stringify({ ...room, ...shown, ...groupClears(shown) }));

  const message = { id: "m1", role: "user", kind: "text", text: "keep me", at: 1 } as const;

  it.each([
    ["pinnedMessageId", "m1", { pinnedMessageId: "m1" }],
    ["section", "Work", { section: "Work" }],
    ["mascotStyle", "icon-05", { mascotStyle: "icon-05" }],
    ["rememberedProjectCwd", "C:/work", { lastProjectCwd: "C:/work" }],
  ] as const)("clears a bot's %s on a client that did not make the change", (field, value, source) => {
    const set = reducer(initialState, { type: "botPatched", bot: { ...botFrame(source), messages: [message] } });
    expect(set.bots[0]?.[field]).toBe(value);
    const cleared = reducer(set, { type: "botPatched", bot: botFrame() });
    expect(cleared.bots[0]?.[field]).toBeFalsy();
    expect(cleared.bots[0]?.messages).toEqual([message]);
  });

  it.each([
    ["pinnedMessageId", "m1", { pinnedMessageId: "m1" }],
    ["section", "Work", { section: "Work" }],
    ["cwd", "C:/work", { cwd: "C:/work" }],
  ] as const)("clears a room's %s on a client that did not make the change", (field, value, source) => {
    const set = reducer(initialState, {
      type: "groupPatched",
      group: { ...groupFrame(source), messages: [message], hasMore: true },
    });
    expect(set.groups[0]?.[field]).toBe(value);
    const cleared = reducer(set, { type: "groupPatched", group: groupFrame() });
    expect(cleared.groups[0]?.[field]).toBeFalsy();
    expect(cleared.groups[0]).toMatchObject({ messages: [message], hasMore: true });
  });
});

describe("pending queued chip", () => {
  const bot = {
    id: "b1",
    threadId: "t1",
    name: "Ada",
    title: "",
    description: "",
    notifications: false,
    color: "green",
    unread: false,
    modelSelection: { instanceId: "acp", model: "fake" },
  } satisfies Omit<Bot, "messages">;

  it("records queue-fallback text and drops it when that user line lands", () => {
    const withBot = reducer(initialState, { type: "botPatched", bot });
    const queued = reducer(withBot, {
      type: "pendingQueued",
      threadId: "t1",
      queueId: "q1",
      text: "later",
    });
    expect(queued.pendingQueued).toEqual({ t1: [{ queueId: "q1", text: "later" }] });
    const landed = reducer(queued, {
      type: "consumePendingQueued",
      threadId: "t1",
      queueId: "q1",
    });
    expect(landed.pendingQueued).toEqual({});
  });

  it("keeps a Shift+Enter multiline message as one entry", () => {
    const withBot = reducer(initialState, { type: "botPatched", bot });
    const queued = reducer(withBot, {
      type: "pendingQueued",
      threadId: "t1",
      queueId: "q-ml",
      text: "line one\nline two",
    });
    expect(queued.pendingQueued).toEqual({ t1: [{ queueId: "q-ml", text: "line one\nline two" }] });
    const landed = reducer(queued, {
      type: "consumePendingQueued",
      threadId: "t1",
      queueId: "q-ml",
    });
    expect(landed.pendingQueued).toEqual({});
  });

  it("leaves the chip on the old thread after a task switch", () => {
    const withBot = reducer(initialState, { type: "botPatched", bot });
    const queued = reducer(withBot, {
      type: "pendingQueued",
      threadId: "t1",
      queueId: "q-stay",
      text: "stay here",
    });
    const switched = reducer(queued, {
      type: "botPatched",
      bot: { ...bot, threadId: "t2", messages: [] },
    });
    expect(switched.pendingQueued).toEqual({ t1: [{ queueId: "q-stay", text: "stay here" }] });
    expect(switched.pendingQueued[switched.bots[0]!.threadId]).toBeUndefined();
    const drained = reducer(switched, {
      type: "consumePendingQueued",
      threadId: "t1",
      queueId: "q-stay",
    });
    expect(drained.pendingQueued).toEqual({});
  });

  it("consumes only the matching queue id when two pending lines share text", () => {
    const withBot = reducer(initialState, { type: "botPatched", bot });
    const first = reducer(withBot, {
      type: "pendingQueued",
      threadId: "t1",
      queueId: "qa",
      text: "same",
    });
    const both = reducer(first, {
      type: "pendingQueued",
      threadId: "t1",
      queueId: "qb",
      text: "same",
    });
    expect(both.pendingQueued).toEqual({
      t1: [
        { queueId: "qa", text: "same" },
        { queueId: "qb", text: "same" },
      ],
    });
    const afterOther = reducer(both, {
      type: "consumePendingQueued",
      threadId: "t1",
      queueId: "qa",
    });
    expect(afterOther.pendingQueued).toEqual({ t1: [{ queueId: "qb", text: "same" }] });
  });

  it("does not add a chip when the drain frame arrives before the POST continuation", () => {
    const withBot = reducer(initialState, { type: "botPatched", bot });
    const drained = reducer(withBot, {
      type: "consumePendingQueued",
      threadId: "t1",
      queueId: "q1",
    });
    expect(drained.pendingQueued).toEqual({});
    const late = reducer(drained, {
      type: "pendingQueued",
      threadId: "t1",
      queueId: "q1",
      text: "later",
    });
    expect(late.pendingQueued).toEqual({});
    expect(late.consumedQueueIds).toEqual({});
  });

  it("reconciles a missed drain from hydration and rejects its late POST continuation", () => {
    const withBot = reducer(initialState, { type: "botPatched", bot });
    const queued = reducer(withBot, {
      type: "pendingQueued",
      threadId: "t1",
      queueId: "q-snapshot",
      text: "already ran",
    });
    const canonical = {
      id: "m-snapshot",
      at: 100,
      role: "user",
      kind: "text",
      text: "already ran",
      queueId: "q-snapshot",
    } satisfies Message;
    const hydrated = reducer(queued, {
      type: "hydrate",
      bots: [{ ...bot, messages: [canonical] }],
      groups: [],
      computerControl: {},
      sidebarOrder: { sectionOrder: [], itemOrder: {} },
    });

    expect(hydrated.pendingQueued).toEqual({});
    expect(hydrated.consumedQueueIds["q-snapshot"]).toBe(true);
    const late = reducer(hydrated, {
      type: "pendingQueued",
      threadId: "t1",
      queueId: "q-snapshot",
      text: "already ran",
    });
    expect(late.pendingQueued).toEqual({});
    expect(late.consumedQueueIds["q-snapshot"]).toBeUndefined();
  });

  it("bounds unmatched queue tombstones from other clients", () => {
    const withBot = reducer(initialState, { type: "botPatched", bot });
    let state = withBot;
    for (let index = 0; index < 100; index += 1) {
      state = reducer(state, {
        type: "consumePendingQueued",
        threadId: "t1",
        queueId: `foreign-${index}`,
      });
    }

    expect(Object.keys(state.consumedQueueIds)).toHaveLength(64);
    expect(state.consumedQueueIds["foreign-0"]).toBeUndefined();
    expect(state.consumedQueueIds["foreign-99"]).toBe(true);

    const late = reducer(state, {
      type: "pendingQueued",
      threadId: "t1",
      queueId: "foreign-99",
      text: "already drained",
    });
    expect(late.pendingQueued).toEqual({});
    expect(late.consumedQueueIds["foreign-99"]).toBeUndefined();
  });

  it("drops a cancelled pending chip without waiting for drain", () => {
    const withBot = reducer(initialState, { type: "botPatched", bot });
    const queued = reducer(withBot, {
      type: "pendingQueued",
      threadId: "t1",
      queueId: "q-drop",
      text: "never mind",
    });
    const cancelled = reducer(queued, {
      type: "cancelQueued",
      botId: "b1",
      threadId: "t1",
      queueId: "q-drop",
    });
    expect(cancelled.pendingQueued).toEqual({});
  });
});

describe("accepted send chrome", () => {
  const idleBot = {
    id: "echo",
    threadId: "t1",
    name: "Echo",
    title: "",
    description: "",
    notifications: true,
    color: "green",
    unread: false,
    modelSelection: { instanceId: "x", model: "y" },
    messages: [{ id: "a1", role: "bot", kind: "text", text: "done", at: 1 }],
    activeLeafId: "a1",
  } satisfies Bot;

  it("paints Thinking even when the action omits sendId", () => {
    const next = reducer({ ...initialState, bots: [idleBot] }, { type: "send", botId: idleBot.id, text: "Hi" });
    expect(
      turnPresenceWaiting({
        busy: next.bots[0]?.busy,
        lastMessage: next.bots[0]?.messages.at(-1),
        accepted: next.acceptedSends[idleBot.threadId],
      }),
    ).toBe(true);
  });

  it("paints Thinking in the same reducer turn as an accepted idle send", () => {
    const next = reducer(
      { ...initialState, bots: [idleBot] },
      { type: "send", botId: idleBot.id, text: "Hi", sendId: "s1" },
    );
    const bot = next.bots[0]!;
    expect(
      turnPresenceWaiting({
        busy: bot.busy,
        activity: bot.activity,
        lastMessage: bot.messages.at(-1),
        accepted: next.acceptedSends[bot.threadId],
      }),
    ).toBe(true);
    expect(bot.busy).toBe(true);
  });

  it("accepts a busy follow-up before the POST queueId arrives", () => {
    const busyBot = { ...idleBot, busy: true, activity: "working" as const };
    const next = reducer(
      { ...initialState, bots: [busyBot] },
      { type: "send", botId: busyBot.id, text: "and then", sendId: "s2" },
    );
    expect(next.pendingQueued[busyBot.threadId]).toBeUndefined();
    expect(next.acceptedSends[busyBot.threadId]).toEqual([
      { sendId: "s2", kind: "sends-next", text: "and then", at: expect.any(Number), after: undefined },
    ]);
    expect(
      turnPresenceWaiting({
        busy: next.bots[0]?.busy,
        lastMessage: next.bots[0]?.messages.at(-1),
        accepted: next.acceptedSends[busyBot.threadId],
      }),
    ).toBe(false);
  });

  it("keeps Thinking through a stale idle bot patch until the send is rejected", () => {
    const sent = reducer(
      { ...initialState, bots: [idleBot] },
      { type: "send", botId: idleBot.id, text: "Hi", sendId: "s1" },
    );
    const stale = reducer(sent, {
      type: "botPatched",
      bot: { ...idleBot, busy: false, activity: "idle" },
    });
    expect(
      turnPresenceWaiting({
        busy: stale.bots[0]?.busy,
        activity: stale.bots[0]?.activity,
        lastMessage: stale.bots[0]?.messages.at(-1),
        accepted: stale.acceptedSends[idleBot.threadId],
      }),
    ).toBe(true);

    const rejected = reducer(stale, {
      type: "sendRejected",
      botId: idleBot.id,
      threadId: idleBot.threadId,
      sendId: "s1",
    });
    expect(rejected.acceptedSends[idleBot.threadId]).toBeUndefined();
    expect(rejected.bots[0]?.busy).toBeFalsy();
    expect(
      turnPresenceWaiting({
        busy: rejected.bots[0]?.busy,
        lastMessage: rejected.bots[0]?.messages.at(-1),
        accepted: rejected.acceptedSends[idleBot.threadId],
      }),
    ).toBe(false);
  });

  it("keeps Thinking after POST settle until the server flips busy", () => {
    const sent = reducer(
      { ...initialState, bots: [idleBot] },
      { type: "send", botId: idleBot.id, text: "Hi", sendId: "s1" },
    );
    const settled = reducer(sent, { type: "sendSettled", threadId: idleBot.threadId, sendId: "s1" });
    expect(
      turnPresenceWaiting({
        busy: settled.bots[0]?.busy,
        lastMessage: settled.bots[0]?.messages.at(-1),
        accepted: settled.acceptedSends[idleBot.threadId],
      }),
    ).toBe(true);

    const confirmed = reducer(settled, {
      type: "botPatched",
      bot: { ...idleBot, busy: true, activity: "working" },
    });
    expect(confirmed.acceptedSends[idleBot.threadId]).toBeUndefined();
    expect(confirmed.bots[0]?.busy).toBe(true);
  });

  it("drops Thinking on an idle hydrate snapshot so chrome cannot stay locked", () => {
    const sent = reducer(
      { ...initialState, bots: [idleBot] },
      { type: "send", botId: idleBot.id, text: "Hi", sendId: "s1" },
    );
    const hydrated = reducer(sent, {
      type: "hydrate",
      bots: [idleBot],
      groups: [],
      computerControl: {},
      sidebarOrder: { sectionOrder: [], itemOrder: {} },
    });
    expect(hydrated.acceptedSends[idleBot.threadId]).toBeUndefined();
    expect(hydrated.bots[0]?.busy).toBeFalsy();
  });

  it("keeps an accepted follow-up through Stop", () => {
    const busyBot = { ...idleBot, busy: true, activity: "working" as const };
    const queued = reducer(
      { ...initialState, bots: [busyBot] },
      { type: "send", botId: busyBot.id, text: "and then", sendId: "s2" },
    );
    const stopped = reducer(queued, { type: "interrupt", botId: busyBot.id });
    expect(stopped.pendingQueued[busyBot.threadId]).toBeUndefined();
    expect(stopped.acceptedSends[busyBot.threadId]).toEqual([
      { sendId: "s2", kind: "sends-next", text: "and then", at: expect.any(Number), after: undefined },
    ]);
  });

  it("forgets a rejected follow-up", () => {
    const busyBot = { ...idleBot, busy: true, activity: "working" as const };
    const queued = reducer(
      { ...initialState, bots: [busyBot] },
      { type: "send", botId: busyBot.id, text: "and then", sendId: "s2" },
    );
    const rejected = reducer(queued, {
      type: "sendRejected",
      botId: busyBot.id,
      threadId: busyBot.threadId,
      sendId: "s2",
    });
    expect(rejected.pendingQueued[busyBot.threadId]).toBeUndefined();
    expect(rejected.acceptedSends[busyBot.threadId]).toBeUndefined();
  });

  it("clears optimistic Thinking and busy on Stop", () => {
    const sent = reducer(
      { ...initialState, bots: [idleBot] },
      { type: "send", botId: idleBot.id, text: "Hi", sendId: "s1" },
    );
    const stopped = reducer(sent, { type: "interrupt", botId: idleBot.id });
    expect(stopped.acceptedSends[idleBot.threadId]).toBeUndefined();
    expect(stopped.bots[0]?.busy).toBeFalsy();
    expect(
      turnPresenceWaiting({
        busy: stopped.bots[0]?.busy,
        lastMessage: stopped.bots[0]?.messages.at(-1),
        accepted: stopped.acceptedSends[idleBot.threadId],
      }),
    ).toBe(false);
  });

  it("paints room Thinking on sendGroup before busyBotId arrives", () => {
    const room = {
      id: "r1",
      threadId: "gt1",
      name: "Launch",
      memberIds: ["echo"],
      defaultResponder: { kind: "member" as const, botId: "echo" },
      bulletin: "",
      unread: false,
      createdAt: 1,
      messages: [{ id: "a1", role: "bot" as const, kind: "text" as const, text: "done", at: 1 }],
    } satisfies Group;
    const withoutId = reducer(
      { ...initialState, bots: [idleBot], groups: [room] },
      { type: "sendGroup", groupId: room.id, text: "go" },
    );
    expect(
      turnPresenceWaiting({
        lastMessage: withoutId.groups[0]?.messages.at(-1),
        accepted: withoutId.acceptedSends[room.threadId],
      }),
    ).toBe(true);

    const next = reducer(
      { ...initialState, bots: [idleBot], groups: [room] },
      { type: "sendGroup", groupId: room.id, text: "go", sendId: "g1" },
    );
    expect(
      turnPresenceWaiting({
        lastMessage: next.groups[0]?.messages.at(-1),
        accepted: next.acceptedSends[room.threadId],
      }),
    ).toBe(true);

    const settled = reducer(next, { type: "sendSettled", threadId: room.threadId, sendId: "g1" });
    expect(
      turnPresenceWaiting({
        lastMessage: settled.groups[0]?.messages.at(-1),
        accepted: settled.acceptedSends[room.threadId],
      }),
    ).toBe(true);
  });
});

describe("resumeTask settle", () => {
  it("uses independent then branches so callback failure cannot settle twice", async () => {
    const { readFileSync } = await import("node:fs");
    const store = readFileSync(new URL("./store.tsx", import.meta.url), "utf8");
    const resume = store.slice(store.indexOf('case "resumeTask": {'), store.indexOf('case "dismissTaskRecovery":', store.indexOf('case "resumeTask": {')));
    expect(resume).toMatch(/\.then\(\s*\(result\) => settle\(null, result\?\.pending === true\),\s*\(error\) =>/);
    expect(resume).not.toContain(".catch(");
    expect(resume).toContain("if (pendingTaskResumes.current.get(key) !== click) return;");
  });
});

describe("sendGroup reject onError", () => {
  it("calls action.onError on receipt rejection", async () => {
    const { readFileSync } = await import("node:fs");
    const store = readFileSync(new URL("./store.tsx", import.meta.url), "utf8");
    const sendGroupCase = store.slice(store.indexOf('/api/groups/${action.groupId}/messages'));
    const thenBlock = sendGroupCase.slice(0, sendGroupCase.indexOf(".catch("));
    expect(thenBlock).toMatch(/receiptRejectsAcceptedSend\(body\)[\s\S]*?action\.onError\?\.\(\)/);
  });
});

describe("auto-speak", () => {
  it("skips replies imported from another PC", () => {
    expect(autoSpeaks({ message: { text: "hello" } })).toBe(true);
    expect(autoSpeaks({ imported: true, message: { text: "hello" } })).toBe(false);
    expect(autoSpeaks({ message: { text: "  " } })).toBe(false);
  });

  it("never reads a summarized note aloud", () => {
    expect(autoSpeaks({ message: { role: "bot", text: "Checking the logs.", summarized: true } })).toBe(false);
    expect(autoSpeaks({ message: { role: "bot", text: "Checking the logs.", replySource: "summary" } })).toBe(false);
  });

  it("stays quiet on a reply you stopped, still reads a finished one", () => {
    expect(autoSpeaks({ message: { role: "bot", text: "Half of the answer", stopped: true } })).toBe(false);
    expect(autoSpeaks({ message: { role: "bot", text: "The whole answer" } })).toBe(true);
  });
});

describe("reply buzz", () => {
  const screen = { selectedId: "bot-1", bots: [{ id: "bot-1", threadId: "t1" }], groups: [] };
  const reply = { threadId: "t1", message: { role: "bot", kind: "text", text: "Done" } };

  it("buzzes once for a finished reply in the open chat", () => {
    const buzz = vi.fn();
    buzzOnReply(reply, screen, true, buzz);
    expect(buzz).toHaveBeenCalledTimes(1);
  });

  it("keeps a reply replayed after wake out of both the buzz and automatic speech", () => {
    const buzz = vi.fn();
    const replay = { ...reply, replayed: true, message: { ...reply.message, text: "Already seen" } };
    buzzOnReply(replay, screen, true, buzz);
    expect.soft(buzz).not.toHaveBeenCalled();
    expect(autoSpeaks(replay)).toBe(false);
  });

  it("keeps an empty final bubble quiet", () => {
    const buzz = vi.fn();
    const empty = { ...reply, message: { ...reply.message, text: "" } };
    buzzOnReply(empty, screen, true, buzz);
    expect(buzz).not.toHaveBeenCalled();
  });

  it("stays silent for hidden pages, other chats, own messages, streams, imports and summarized notes", () => {
    const buzz = vi.fn();
    buzzOnReply(reply, screen, false, buzz);
    buzzOnReply({ ...reply, threadId: "t2" }, screen, true, buzz);
    buzzOnReply({ ...reply, message: { role: "user", kind: "text" } }, screen, true, buzz);
    buzzOnReply({ ...reply, message: { role: "bot", kind: "reasoning" } }, screen, true, buzz);
    buzzOnReply({ ...reply, imported: true }, screen, true, buzz);
    buzzOnReply({ ...reply, message: { role: "bot", kind: "text", summarized: true } }, screen, true, buzz);
    buzzOnReply({ ...reply, message: { ...reply.message, replySource: "summary" } }, screen, true, buzz);
    expect(buzz).not.toHaveBeenCalled();
  });
});

describe("formatDateTime", () => {
  const at = Date.UTC(2026, 2, 4, 7, 5);

  it("follows the locale it is given, not the host's", () => {
    expect(formatDateTime(at, "en")).toMatch(/^\d{1,2}\/\d{1,2}\/2026, /);
    expect(formatDateTime(at, "ko")).toMatch(/^2026\. \d{1,2}\. \d{1,2}\. /);
    expect(formatDateTime(at, "ko")).not.toBe(formatDateTime(at, "en"));
  });

  it("falls back to the host locale when none is given", () => {
    expect(formatDateTime(at)).toBe(new Date(at).toLocaleString());
  });
});

describe("formatTime", () => {
  const at = Date.UTC(2026, 2, 4, 7, 5);

  it("follows the locale it is given, not the host's", () => {
    expect(formatTime(at, "en")).toMatch(/^\d{1,2}:\d{2} /);
    expect(formatTime(at, "ko")).toMatch(/ \d{1,2}:\d{2}$/);
    expect(formatTime(at, "ko")).not.toBe(formatTime(at, "en"));
  });

  it("follows a time zone change while the app is open", () => {
    const tz = process.env.TZ;
    try {
      process.env.TZ = "UTC";
      expect(formatTime(at, "en-GB")).toBe("7:05");
      process.env.TZ = "Asia/Seoul";
      expect(formatTime(at, "en-GB")).toBe("16:05");
    } finally {
      if (tz === undefined) delete process.env.TZ;
      else process.env.TZ = tz;
    }
  });
});

describe("hydrate screen frames", () => {
  it("keeps pixels only for the newest screen frames", () => {
    const frames: Message[] = Array.from({ length: 12 }, (_, i) => ({
      id: `s${i}`,
      role: "bot",
      kind: "screen",
      text: "",
      at: i,
      png: `png-${i}`,
      mime: "image/png",
    }));
    const bot = {
      id: "cua",
      threadId: "thread-cua",
      name: "cua",
      title: "",
      description: "",
      notifications: true,
      color: "green",
      unread: false,
      modelSelection: { instanceId: "codex", model: "default" },
      messages: frames,
    } satisfies Bot;
    const hydrated = reducer(initialState, {
      type: "hydrate",
      bots: [bot],
      groups: [],
      computerControl: {},
      sidebarOrder: { sectionOrder: [], itemOrder: {} },
    });
    const pngs = hydrated.bots[0]!.messages.map((message) => message.png);
    expect(pngs.filter(Boolean)).toEqual(["png-4", "png-5", "png-6", "png-7", "png-8", "png-9", "png-10", "png-11"]);
    expect(hydrated.bots[0]!.messages).toHaveLength(12);
  });
});

describe("paged transcripts", () => {
  const row = (i: number): Message => ({ id: `m${i}`, at: i, role: "user", kind: "text", text: `row ${i}` });
  const rows = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => row(from + i));
  const bot = (messages: Message[], hasMore: boolean): Bot => ({
    id: "a",
    threadId: "thread-a",
    name: "a",
    title: "",
    description: "",
    notifications: true,
    color: "green",
    unread: false,
    modelSelection: { instanceId: "codex", model: "default" },
    messages,
    hasMore,
  });
  const group = (messages: Message[], hasMore: boolean): Group => ({
    id: "g",
    threadId: "thread-a",
    name: "Room",
    memberIds: [],
    defaultResponder: { kind: "everyone" },
    bulletin: "",
    unread: false,
    messages,
    hasMore,
    createdAt: 1,
  });
  const hydrate = (state: typeof initialState, bots: Bot[], groups: Group[] = []) =>
    reducer(state, { type: "hydrate", bots, groups, computerControl: {}, sidebarOrder: { sectionOrder: [], itemOrder: {} } });
  const ids = (state: typeof initialState) => state.bots[0]!.messages.map((message) => message.id);
  const question: Message = { ...row(200), role: "bot", kind: "options", card: { title: "Question", subtitle: "Pick one", options: ["Yes", "No"], askUser: true, staysOpen: true } };
  const scrollBack = (state: AppState) => reducer(state, {
    type: "olderMessages", threadId: "thread-a", before: "m271", messages: [question, ...rows(201, 271)], hasMore: true,
  });

  it.each(["bot", "group"])("clears Thinking only for a delivered %s send on idle reconnect before receipt", (where) => {
    const snapshot = (state: AppState, messages: Message[]) => where === "bot"
      ? hydrate(state, [bot(messages, false)])
      : hydrate(state, [], [group(messages, false)]);
    const opened = snapshot(initialState, []);
    const sent = reducer(opened, where === "bot"
      ? { type: "send", botId: "a", text: "which tree?", sendId: "s1", posting: true }
      : { type: "sendGroup", groupId: "g", text: "which tree?", sendId: "s1" });
    const line: Message = { ...row(1), role: "user", text: "which tree?", sendId: "s1" };
    const answer: Message = { ...row(2), role: "bot", text: "Pine", parentId: line.id };
    expect(snapshot(sent, [{ ...line, sendId: "other" }]).acceptedSends["thread-a"]).toMatchObject([{ sendId: "s1", posting: true }]);
    const back = snapshot(sent, [line, answer]);
    expect(back.acceptedSends["thread-a"]).toBeUndefined();
    expect(back.bots[0]?.busy).toBeFalsy();
  });

  it("ignores a pick that lost its row before it landed", () => {
    const opened = hydrate(initialState, [bot([], false)], [group([], false)]);
    const picked = reducer(opened, { type: "select", id: "a" });
    const removed = reducer(picked, { type: "groupDeleted", groupId: "g" });
    expect(reducer(removed, { type: "select", id: "g" })).toBe(removed);
  });

  it("keeps the window's choice across an unreadable list, until a good list confirms a deletion", () => {
    const bots = [bot([], false), { ...bot([], false), id: "b", threadId: "thread-b" }];
    const chosen = reducer(hydrate(initialState, bots), { type: "select", id: "b" });
    const lost = reducer(chosen, { type: "hydrate", bots: [], groups: [], botsUnreadable: true, sidebarOrder: { sectionOrder: [], itemOrder: {} } });
    expect(hydrate(lost, bots).selectedId).toBe("b");
    expect(hydrate(lost, bots.slice(0, 1)).selectedId).toBe("a");
  });

  it.each(["bot", "group"])("a new %s task never borrows the last task's lines before its own arrive", (kind) => {
    const opened = hydrate(initialState, [bot(rows(1, 3), true)], [group(rows(3, 6), true)]);
    const changed = kind === "bot"
      ? reducer(opened, { type: "botPatched", bot: { ...opened.bots[0]!, threadId: "thread-b", messages: undefined } }).bots[0]!
      : reducer(opened, { type: "groupPatched", group: { id: "g", threadId: "thread-b" } }).groups[0]!;
    expect(changed).toMatchObject({ threadId: "thread-b", messages: [] });
    expect(changed.hasMore).toBeFalsy();
  });

  it("prepends an older page only onto the head it was requested before", () => {
    const state = hydrate(initialState, [bot(rows(4, 6), true)]);
    const older = reducer(state, { type: "olderMessages", threadId: "thread-a", before: "m4", messages: rows(2, 4), hasMore: true });
    expect(ids(older)).toEqual(["m2", "m3", "m4", "m5"]);
    const stale = reducer(older, { type: "olderMessages", threadId: "thread-a", before: "m4", messages: rows(0, 2), hasMore: false });
    expect(ids(stale)).toEqual(ids(older));
    const top = reducer(older, { type: "olderMessages", threadId: "thread-a", before: "m2", messages: rows(0, 2), hasMore: false });
    expect(ids(top)).toEqual(["m0", "m1", "m2", "m3", "m4", "m5"]);
    expect(top.bots[0]!.hasMore).toBe(false);
  });

  it("keeps loaded lines and the older page on its way through a sync update", () => {
    const state = hydrate(initialState, [bot(rows(200, 400), true)]);
    const reading = reducer(state, { type: "olderMessages", threadId: "thread-a", before: "m200", messages: rows(100, 200), hasMore: true });
    const page = bot(rows(202, 402), true);
    page.messages[0] = { ...row(202), text: "edited" };
    const updated = reducer(reading, { type: "botPatched", bot: page, history: true });
    expect(ids(updated)).toEqual(rows(100, 402).map(message => message.id));
    expect(updated.bots[0]!.messages[102]!.text).toBe("edited");
    const older = reducer(updated, { type: "olderMessages", threadId: "thread-a", before: "m100", messages: rows(0, 100), hasMore: false });
    expect(ids(older)).toEqual(rows(0, 402).map(message => message.id));
    expect(older.bots[0]!.hasMore).toBe(false);
  });

  it("keeps the start of the chat when the next sync page follows it directly", () => {
    const state = hydrate(initialState, [bot(rows(100, 300), true)]);
    const reading = reducer(state, { type: "olderMessages", threadId: "thread-a", before: "m100", messages: rows(0, 100), hasMore: false });
    const page = bot(rows(300, 500), true);
    page.messages[0] = { ...row(300), parentId: "m299" };
    const updated = reducer(reading, { type: "botPatched", bot: page, history: true });
    expect(updated.bots[0]!.messages).toHaveLength(500);
    expect(updated.bots[0]!.hasMore).toBe(false);
  });

  it("keeps a live room line that arrived while the sync page was being read", () => {
    const state = hydrate(initialState, [], [group(rows(0, 2), false)]);
    const live = reducer(state, { type: "messageAdded", threadId: "thread-a", message: { ...row(3), parentId: "m2" } });
    expect(live.groups[0]!.messages.at(-1)?.id).toBe("m3");
    const updated = reducer(live, { type: "groupPatched", group: group(rows(0, 3), false) });
    expect(updated.groups[0]!.messages.map(message => message.id)).toEqual(["m0", "m1", "m2", "m3"]);
  });

  it("keeps only the replies to a newly arrived parent until a complete room page removes them", () => {
    const held = [...rows(0, 2), { ...row(3), parentId: "m2" }, { ...row(4), parentId: "m3" }, { ...row(5), parentId: "m1" }];
    const state = hydrate(initialState, [], [group(held, false)]);
    const frame: Action = { type: "groupPatched", group: group(rows(0, 3), false) };
    const joined = reducer(state, frame);
    expect(joined.groups[0]!.messages.map(message => message.id)).toEqual(["m0", "m1", "m2", "m3", "m4"]);
    expect(reducer(joined, frame).groups[0]!.messages).toEqual(rows(0, 3));
  });

  it("drops loaded scrollback on a re-hydrate, since it may have missed edits", () => {
    const loaded = hydrate(initialState, [bot(rows(0, 6), false)]);
    const rehydrated = hydrate(loaded, [bot(rows(3, 7), true)]);
    expect(ids(rehydrated)).toEqual(["m3", "m4", "m5", "m6"]);
    expect(rehydrated.bots[0]!.hasMore).toBe(true);
  });

  it("applies a patch for an unloaded row to the older page before it lands", () => {
    const room = { id: "g", threadId: "thread-g", name: "Room", memberIds: [], messages: rows(200, 202), hasMore: true } as unknown as Group;
    const reacted = (id: string): Message => ({ ...row(Number(id.slice(1))), reactions: [{ emoji: "👍", by: "user" }] });
    let state = reducer(initialState, {
      type: "hydrate",
      bots: [bot(rows(200, 202), true)],
      groups: [room],
      computerControl: {},
      sidebarOrder: { sectionOrder: [], itemOrder: {} },
    });
    for (const threadId of ["thread-a", "thread-g"]) {
      state = reducer(state, { type: "messagePatched", threadId, message: reacted("m199") });
      state = reducer(state, { type: "olderMessages", threadId, before: "m200", messages: rows(198, 200), hasMore: true });
    }
    expect(state.bots[0]!.messages.find((m) => m.id === "m199")!.reactions).toHaveLength(1);
    expect(state.groups[0]!.messages.find((m) => m.id === "m199")!.reactions).toHaveLength(1);
    expect(state.bots[0]!.messages.find((m) => m.id === "m198")!.reactions).toBeUndefined();
  });

  describe("when lines on an older page are joined in between shown ones", () => {
    const line = (id: string, at: number, parentId: string | null): Message => ({ id, at, role: "bot", kind: "text", text: id, parentId });
    const [a, b, c, d, e] = [line("a", 1, null), line("b", 2, "a"), line("c", 3, "b"), line("d", 5, "c"), line("e", 6, "d")] as const;
    // Another PC's lines, saved here before c. They belong between c and d; only the first of them and d change.
    const [x, y] = [line("x", 4, "b"), line("y", 4, "x")] as const;
    const shown = (state: AppState) => visibleMessages(state.bots[0]!).map((message) => message.id);
    const patch = (state: AppState, message: Message) => reducer(state, { type: "messagePatched", threadId: "thread-a", message });
    const joined = (loaded: Message[]) => {
      const opened = hydrate(initialState, [{ ...bot(loaded, true), activeLeafId: "e" }]);
      const moved = patch(patch(opened, { ...x, parentId: "c" }), { ...d, parentId: "y" });
      return reducer(moved, { type: "threadActive", threadId: "thread-a", activeLeafId: "e" });
    };
    const page = (state: AppState, before: string, messages: Message[]) =>
      reducer(state, { type: "olderMessages", threadId: "thread-a", before, messages, hasMore: messages[0]!.id !== "a" });

    it("keeps every shown line, and shows the joined ones once their page is loaded", () => {
      const state = joined([c, d, e]);
      expect(shown(state)).toEqual(["c", "d", "e"]);
      expect(shown(page(state, "c", [a, b, { ...x, parentId: "c" }, y]))).toEqual(["a", "b", "c", "x", "y", "d", "e"]);
    });

    it("keeps every shown line when only the last joined one is loaded", () => {
      const state = joined([y, c, d, e]);
      expect(shown(state)).toEqual(["c", "d", "e"]);
      const more = page(state, "y", [{ ...x, parentId: "c" }]);
      expect(shown(more)).toEqual(["c", "x", "y", "d", "e"]);
      expect(shown(page(more, "x", [a, b]))).toEqual(["a", "b", "c", "x", "y", "d", "e"]);
    });

    describe("and one of them moves out of the loaded page", () => {
      const row = (i: number, parent = i - 1) => line(`r${i}`, i, i ? `r${parent}` : null);
      const part = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => row(from + i));
      const open = (from: number) => hydrate(initialState, [{ ...bot(part(from, 100), true), activeLeafId: "r99" }]);
      const older = (state: AppState, from: number, moved: Message[] = []) => reducer(state, {
        type: "olderMessages", threadId: "thread-a", before: state.bots[0]!.messages[0]!.id, hasMore: from > 0,
        messages: part(from, from + 20).map((each) => moved.find((other) => other.id === each.id) ?? each),
      });
      const order = (...parts: Message[][]) => parts.flat().map((each) => each.id);
      const orders = (moves: Message[]): Message[][] => moves.length < 2 ? [moves]
        : moves.flatMap((move) => orders(moves.filter((other) => other !== move)).map((rest) => [move, ...rest]));

      // the oldest loaded line goes below five others
      const down = [row(81, 79), row(80, 85), row(86, 80)];
      it.each(orders(down).map((moves) => [moves.map((move) => move.id).join(), moves] as const))("shows each older page when the oldest loaded line goes down (%s)", (_, moves) => {
        let state = moves.reduce(patch, open(80));
        expect(shown(state)).toHaveLength(20);
        const end = order(part(81, 86), [row(80)], part(86, 100));
        for (const from of [60, 40, 20, 0]) expect(shown(state = older(state, from))).toEqual(order(part(from, 80)).concat(end));
      });

      // a loaded line goes up into an older page
      const up = [row(90, 70), row(91, 89)];
      it.each(orders([...up, row(71, 90)]).map((moves) => [moves.map((move) => move.id).join(), moves] as const))("shows each older page when a loaded line goes up (%s)", (_, moves) => {
        let state = moves.reduce(patch, open(80));
        expect(shown(state).length).toBeGreaterThanOrEqual(19);
        state = older(state, 60, [row(71, 90)]);
        const end = order(part(60, 71), [row(90)], part(71, 90), part(91, 100));
        expect(shown(state)).toEqual(end);
        for (const from of [40, 20, 0]) expect(shown(state = older(state, from))).toEqual(order(part(from, 60)).concat(end));
      });

      // ten loaded lines go up below the fifth of all, 75 lines higher
      const run = [row(85, 4), row(95, 84)];
      it.each(orders(run).map((moves) => [moves.map((move) => move.id).join(), moves] as const))("keeps a run of lines that goes far up on screen until its page is loaded (%s)", (_, moves) => {
        let state = open(80);
        for (const move of moves) expect(shown(state = patch(state, move))).toEqual(order(part(80, 100)));
        for (const from of [60, 40, 20]) expect(shown(state = older(state, from))).toEqual(order(part(from, 100)));
        expect(shown(older(state, 0, [row(5, 94)]))).toEqual(order(part(0, 5), part(85, 95), part(5, 85), part(95, 100)));
      });

      const swapped = [row(99, 97), row(98, 99)];
      it.each(orders(swapped).map((moves) => [moves.map((move) => move.id).join(), moves] as const))("shows both of the last two lines when they change places (%s)", (_, moves) => {
        const state = reducer(moves.reduce(patch, open(80)), { type: "threadActive", threadId: "thread-a", activeLeafId: "r98" });
        expect(shown(state)).toEqual(order(part(80, 98), [row(99), row(98)]));
      });

      it("names the first shown line that is not loaded, by the new places", () => {
        const missing = (state: AppState) => missingRow(state.bots[0]!.messages, state.bots[0]!.activeLeafId);
        expect(missing(open(80))).toBe("r79");
        expect(missing(patch(open(80), row(90, 40)))).toBe("r40");
        expect(missing(open(0))).toBeUndefined();
        expect(missing(patch(open(80), row(81, 90)))).toBeUndefined();
        expect(missing(reducer(open(80), { type: "threadActive", threadId: "thread-a", activeLeafId: "r40" }))).toBe("r40");
      });

      it("puts the lines that come with a page below its first row, and the rows it had in their place", () => {
        const opened = hydrate(initialState, [{ ...bot([row(80), ...part(40, 45), ...part(81, 100)], true), activeLeafId: "r99" }]);
        const next = reducer(opened, { type: "olderMessages", threadId: "thread-a", before: "r80", hasMore: true, messages: part(40, 80), lines: [...part(30, 40), row(44)] });
        expect(next.bots[0]!.messages.map((each) => each.id)).toEqual(order([row(40)], part(30, 40), part(41, 100)));
        expect(shown(next)).toEqual(order(part(30, 100)));
      });

      it.each([10, 7])("scrolls up whole when joins put lines below, across and far above the loaded ones (pages of %i)", (limit) => {
        const run = part(76, 84).filter((each) => each.id !== "r80");
        const after = order([row(0)], [row(80)], part(1, 100).filter((each) => each.id !== "r80" && !run.some((other) => other.id === each.id)));
        after.splice(after.indexOf("r90"), 0, ...order(run));
        const saved = part(0, 100).map((each) => ({ ...each, parentId: after[after.indexOf(each.id) - 1] ?? null }));
        let state = saved.reduce(patch, open(80));
        expect(shown(state)).toEqual(order(part(80, 100)));
        for (let asked = 0; state.bots[0]!.hasMore; asked++) {
          expect(asked).toBeLessThan(100 / limit);
          const { messages, activeLeafId } = state.bots[0]!;
          const before = messages[0]!.id;
          const stop = saved.findIndex((each) => each.id === before);
          const page = saved.slice(Math.max(0, stop - limit), stop);
          const from = missingRow(messages, activeLeafId);
          const lines = after.slice(0, after.indexOf(from!) + 1).slice(-limit).map((id) => saved.find((each) => each.id === id)!).filter((each) => !page.includes(each));
          state = reducer(state, { type: "olderMessages", threadId: "thread-a", before, hasMore: stop > limit, messages: page, lines });
        }
        expect(shown(state)).toEqual(after);
      });

      it("shows the chosen version alone once its way up is loaded, though the one before it was longer", () => {
        let state = hydrate(initialState, [{ ...bot([row(3), row(2), ...part(4, 100), line("v", 100, "r3")], true), activeLeafId: "r99" }]);
        state = [row(3, 0), row(1, 4), row(5, 2)].reduce(patch, state);
        state = reducer(state, { type: "threadActive", threadId: "thread-a", activeLeafId: "v" });
        state = reducer(state, { type: "olderMessages", threadId: "thread-a", before: "r3", hasMore: false, messages: [row(0), row(1, 4), row(2)] });
        expect(shown(state)).toEqual(["r0", "r3", "v"]);
      });

      it("keeps the version picked between two joins when the last batch only moves lines", () => {
        const opened = hydrate(initialState, [{ ...bot([...part(0, 8), row(8, 4), row(9)], false), activeLeafId: "r7" }]);
        const picked = reducer(opened, { type: "threadActive", threadId: "thread-a", activeLeafId: "r9" });
        const joined = [row(4, 1), row(2, 6), row(7, 3)].reduce(patch, picked);
        const done = reducer(joined, { type: "botPatched", bot: { ...bot([], false), messages: undefined } });
        expect(shown(done)).toEqual(["r0", "r1", "r4", "r8", "r9"]);
      });

      it("takes the new places when an older page closes a loop in the old ones", () => {
        const after = [0, 1, 12, 13, 14, 17, 2, 3, 4, 5, 6, 15, 16, 7, 8, 9, 10, 11, 18];
        const saved = part(0, 19).map((_, i) => row(i, after[after.indexOf(i) - 1]));
        const opened = hydrate(initialState, [{ ...bot(part(11, 19), true), activeLeafId: "r18" }]);
        const state = reducer(saved.reduce(patch, opened), { type: "olderMessages", threadId: "thread-a", before: "r11", hasMore: true, messages: saved.slice(3, 11) });
        expect(shown(state)).toEqual(after.slice(7).map((i) => `r${i}`));
      });

      it("ends a version change where the lines go round", () => {
        const opened = hydrate(initialState, [{ ...bot([row(80, 85), ...part(81, 86)], true), activeLeafId: "r85" }]);
        expect(reducer(opened, { type: "switchBranch", botId: "a", messageId: "r80" }).bots[0]!.activeLeafId).toBe("r80");
      });

      it("goes on up past a page it already holds", () => {
        let state = open(80);
        for (const late of part(40, 60)) state = reducer(state, { type: "messageAdded", threadId: "thread-a", message: late, imported: true });
        state = older(older(state, 60), 40);
        expect(state.bots[0]!.messages[0]!.id).toBe("r40");
        expect(shown(older(state, 20))).toEqual(order(part(20, 100)));
      });
    });

    it("takes its place when the line above it comes in as a new message", () => {
      const waits = patch(hydrate(initialState, [{ ...bot([a, b, c, d, e], false), activeLeafId: "e" }]), { ...d, parentId: "x" });
      expect(shown(waits)).toEqual(["a", "b", "c", "d", "e"]);
      expect(shown(reducer(waits, { type: "messageAdded", threadId: "thread-a", message: { ...x, parentId: "c" }, imported: true }))).toEqual(["a", "b", "c", "x", "d", "e"]);
    });

    it("keeps later changes to a line that waits for its place", () => {
      const reacted = reducer(joined([c, d, e]), { type: "toggleReaction", threadId: "thread-a", messageId: "d", emoji: "👍" });
      const edited = patch(reacted, { ...reacted.bots[0]!.messages.find((message) => message.id === "d")!, text: "longer", parentId: "y" });
      expect(shown(edited)).toEqual(["c", "d", "e"]);
      const landed = page(edited, "c", [a, b, { ...x, parentId: "c" }, y]);
      expect(shown(landed)).toEqual(["a", "b", "c", "x", "y", "d", "e"]);
      expect(landed.bots[0]!.messages.find((message) => message.id === "d")).toMatchObject({ text: "longer", reactions: [{ emoji: "👍" }] });
    });
  });

  it("shows no branch, rather than another one, while a paged leaf is unloaded", () => {
    expect(visibleMessages({ messages: rows(300, 302), activeLeafId: "m99", hasMore: true })).toEqual([]);
    expect(visibleMessages({ messages: rows(0, 2), activeLeafId: "m99" }).map((m) => m.id)).toEqual(["m0", "m1"]);
  });

  it("returns the same visible branch until the messages or the leaf change", () => {
    const chain = rows(0, 3).map((m, i) => (i ? { ...m, parentId: `m${i - 1}` } : m));
    const branch = visibleMessages({ messages: chain, activeLeafId: "m2" });
    expect(branch.map((m) => m.id)).toEqual(["m0", "m1", "m2"]);
    expect(visibleMessages({ messages: chain, activeLeafId: "m2" })).toBe(branch);
    expect(visibleMessages({ messages: chain, activeLeafId: "m1" }).map((m) => m.id)).toEqual(["m0", "m1"]);
    const appended = [...chain, { ...row(3), parentId: "m2" }];
    const longer = visibleMessages({ messages: appended, activeLeafId: "m3" });
    expect(longer.map((m) => m.id)).toEqual(["m0", "m1", "m2", "m3"]);
    expect(visibleMessages({ messages: appended, activeLeafId: "m3" })).toBe(longer);
  });

  it("drops the old thread's hasMore when a task switch frame carries the full transcript", () => {
    const state = hydrate(initialState, [bot(rows(4, 6), true)]);
    const { hasMore: _hasMore, ...full } = bot(rows(0, 2), false);
    const switched = reducer(state, { type: "botPatched", bot: { ...full, threadId: "thread-b" } });
    expect(switched.bots[0]!.hasMore).toBeFalsy();
  });

  it.each([
    ["botPatched", "full frame"],
    ["taskSwitched", "direct response"],
    ["taskSwitched", "after a slim frame"],
    ["groupPatched", "full frame"],
    ["groupPatched", "after a slim frame"],
  ] as const)("pins a waiting card after a cross-thread %s (%s)", (type, delivery) => {
    const opened = bot(rows(271, 301), true);
    const room = group(opened.messages, true);
    const list = type === "groupPatched" ? "groups" : "bots";
    const state = { ...initialState, bots: list === "bots" ? [opened] : [], groups: list === "groups" ? [room] : [] };
    const scrolled = scrollBack(state);
    expect(scrolled[list][0]!.pageHead).toBe("m271");

    const replace = (threadId: string, messages: Message[]): Action => type === "groupPatched"
      ? { type, group: { id: room.id, threadId, messages, hasMore: true } }
      : { type, bot: { ...opened, threadId, messages } };
    const slim: Action = type === "groupPatched"
      ? { type, group: { id: room.id, threadId: "thread-b" } }
      : { type: "botPatched", bot: { ...opened, threadId: "thread-b", messages: undefined } };
    const pending = delivery === "after a slim frame" ? reducer(scrolled, slim) : scrolled;
    const messages = type === "groupPatched" && delivery === "full frame" ? [...rows(1, 3), row(271)] : rows(1, 3);
    const switched = reducer(pending, replace("thread-b", messages));
    expect.soft(switched[list][0]!.pageHead).toBeUndefined();
    expect.soft(pinnedQuestion(switched[list][0]!)).toBeNull();
    expect.soft(switched[list][0]!.messages.map((message) => message.id)).toEqual(messages.map((message) => message.id));

    const returned = reducer(switched, replace("thread-a", [...rows(101, 200), question, ...rows(201, 301)]));
    expect.soft(pinnedQuestion(returned[list][0]!)).toBe(question);
    expect(returned[list][0]!.pageHead).toBeUndefined();
  });

  it.each([
    ["passive window", ["botPatched"]],
    ["SSE first", ["botPatched", "taskSwitched"]],
    ["HTTP first", ["taskSwitched", "botPatched"]],
  ] as const)("pins only the destination question after a slim frame (%s)", (_delivery, frames) => {
    const opened = bot(rows(271, 301), true);
    const scrolled = scrollBack({ ...initialState, bots: [opened] });
    const waiting: Message = { ...question, id: "b1", card: { ...question.card!, subtitle: "Pick for B" } };
    const live: Message = { id: "b2", role: "bot", kind: "text", text: "Live", at: 302, parentId: waiting.id };
    const destination = { ...opened, threadId: "thread-b", hasMore: false, activeLeafId: waiting.id };
    const slim = { ...destination, messages: undefined, activeLeafId: undefined };
    const pending = reducer(scrolled, { type: "botPatched", bot: slim });
    expect(visibleMessages(pending.bots[0]!)).toEqual([]);

    let state = reducer(pending, { type: "messageAdded", threadId: "thread-b", message: live });
    for (const type of frames) {
      state = reducer(state, { type, bot: { ...destination, messages: [waiting] } });
      const switched = state.bots[0]!;
      expect.soft(switched.pageHead).toBeUndefined();
      expect.soft(ids(state)).toEqual([waiting.id, live.id]);
      expect.soft(pinnedQuestion(switched)).toBe(waiting);
      expect.soft(openQuestions(switched)).toEqual([waiting]);
    }
  });

  it.each(["bots", "groups"] as const)("keeps earlier pages above a refreshed tail for %s", list => {
    const page = rows(271, 301);
    const scrolled = scrollBack({ ...initialState, bots: [bot(page, true)], groups: [group(page, true)] });
    const more = rows(282, 312);
    const refreshed = reducer(scrolled, list === "bots"
      ? { type: "taskSwitched", bot: bot(more, true) }
      : { type: "groupPatched", group: group(more, true) });
    const chat = refreshed[list][0]!;
    expect(chat.messages.map(row => row.id)).toEqual(rows(200, 312).map(row => row.id));
    expect(chat.pageHead).toBe("m271");
    expect(pinnedQuestion(chat)).toBeNull();
    expect(chat.hasMore).toBe(true);
  });

  it.each(["bot", "room"] as const)("keeps earlier %s rows without pinning stale cards after a missed replay", kind => {
    const held = [{ ...question, id: "m101" }, ...rows(102, 301)];
    const next = rows(102, 302);
    const state = kind === "bot" ? hydrate(initialState, [bot(held, true)]) : hydrate(initialState, [], [group(held, true)]);
    const fresh = reducer(state, {
      type: "hydrate", keepThread: "thread-a", bots: kind === "bot" ? [bot(next, true)] : [],
      groups: kind === "room" ? [group(next, true)] : [], sidebarOrder: { sectionOrder: [], itemOrder: {} },
    });
    const chat = fresh.bots[0] ?? fresh.groups[0]!;
    expect(chat.messages[0]).toBe(held[0]);
    expect(pinnedQuestion(chat)).toBeNull();
  });

  it("keeps the selected branch's question and workers as its rows move before the opening cursor", () => {
    const branch = rows(1, 51).map((row, i) => ({ ...row, parentId: i ? `m${i}` : null }));
    const launch: Message = { ...branch[1]!, role: "bot", kind: "launch", remoteWorker: true, text: "Launched W0 | Opus 5.5 | high\nSession: 00000000-1" };
    const selected = [branch[0]!, launch, ...branch.slice(2, -1), { ...question, id: "m50", parentId: "m49" }];
    const other = rows(51, 251).map((row, i) => ({ ...row, parentId: i ? `m${i + 50}` : "m1" }));
    const page = { ...bot([other[0]!, ...selected, ...other.slice(1)], true), activeLeafId: "m50" };
    const scrolled = reducer({ ...initialState, bots: [page] }, {
      type: "olderMessages", threadId: page.threadId, before: "m51", messages: selected, hasMore: false,
    });
    for (const chat of [page, scrolled.bots[0]!]) {
      expect.soft(pinnedQuestion(chat)?.id).toBe("m50");
      expect.soft(paneWorkerRuns(visibleMessages(chat), chat)).toHaveLength(1);
    }
  });

  it("keeps the physical cursor when a repeated page includes a branch from farther back", () => {
    const page = { ...bot([row(101), ...rows(1, 51), ...rows(102, 301)], true), activeLeafId: "m50" };
    const scrolled = reducer({ ...initialState, bots: [page] }, {
      type: "olderMessages", threadId: page.threadId, before: "m101", messages: rows(1, 101), hasMore: false,
    });
    const refreshed = reducer(scrolled, { type: "taskSwitched", bot: page });
    expect(ids(refreshed)).toEqual(ids(scrolled));
    expect(refreshed.bots[0]!.hasMore).toBe(false);
    expect(refreshed.bots[0]!.pageHead).toBe("m101");
  });

  it.each(["bot", "room"] as const)("keeps a question settled while the %s page opens", kind => {
    const threadId = "other";
    const room = group(rows(50, 60), false);
    const start = bot(rows(50, 60), false);
    const slim = kind === "room"
      ? reducer({ ...initialState, groups: [room] }, { type: "groupPatched", group: { id: room.id, threadId } })
      : reducer({ ...initialState, bots: [start] }, { type: "botPatched", bot: { ...start, threadId, messages: undefined } });
    const answer = { ...question, card: { ...question.card!, dismissed: true } };
    const pending = reducer(slim, { type: "messagePatched", threadId, message: answer });
    const view = { threadId, messages: [question], hasMore: true };
    const incoming: Action = kind === "room"
      ? { type: "groupPatched", group: { id: room.id, ...view } }
      : { type: "botPatched", bot: { ...start, ...view } };
    const loaded = reducer(pending, incoming);
    const again = reducer(loaded, kind === "room" ? incoming : { type: "taskSwitched", bot: { ...start, ...view } });
    expect(pinnedQuestion(again.groups[0] ?? again.bots[0]!)).toBeNull();
  });

  it.each(["bot", "room"] as const)("uses a held %s edit only on its own visit", kind => {
    const start = bot(rows(50, 60), false);
    const room = group(start.messages, false);
    let state = { ...initialState, bots: [start], groups: [room] };
    const visit = (threadId: string, messages?: Message[]) => {
      state = reducer(state, kind === "bot"
        ? { type: "botPatched", bot: { ...start, threadId, messages } }
        : { type: "groupPatched", group: { id: room.id, threadId, messages } });
    };
    const threadId = "other";
    const dismissed = { ...question, card: { ...question.card!, dismissed: true } };
    visit(threadId);
    state = reducer(state, { type: "messagePatched", threadId, message: question });
    visit(threadId, [question]);
    state = reducer(state, { type: "messagePatched", threadId, message: dismissed });
    const current = () => kind === "bot" ? state.bots[0]! : state.groups[0]!;
    expect(pinnedQuestion(current())).toBeNull();
    visit("home", start.messages);
    visit(threadId);
    visit(threadId, [dismissed]);
    expect(pinnedQuestion(current())).toBeNull();
  });

  it.each(["bot", "room"] as const)("uses the server's rows inside a refreshed %s page", kind => {
    const refresh = (held: Message[], messages: Message[], hasMore: boolean) => {
      const next = kind === "room"
        ? reducer({ ...initialState, groups: [group(held, false)] }, { type: "groupPatched", group: group(messages, hasMore) })
        : reducer({ ...initialState, bots: [bot(held, false)] }, { type: "botPatched", bot: bot(messages, hasMore) });
      return (next.groups[0] ?? next.bots[0]!).messages.map(message => message.id);
    };
    expect.soft(refresh([row(1)], [], false)).toEqual([]);
    expect.soft(refresh(rows(1, 3), [row(2)], false)).toEqual(["m2"]);
    expect.soft(refresh(rows(1, 4), rows(1, 3), false)).toEqual(["m1", "m2"]);
    expect.soft(refresh(rows(1, 6), [row(2), row(4)], true)).toEqual(["m1", "m2", "m4", "m5"]);
    expect.soft(refresh(rows(1, 4), [row(1), row(4)], false)).toEqual(["m1", "m4"]);
  });

  it.each(["bot", "room"] as const)("keeps a new %s reply when the empty switch response follows the stream", kind => {
    const start = kind === "room"
      ? { ...initialState, groups: [group([], false)] }
      : { ...initialState, bots: [bot([], false)] };
    const live = reducer(start, { type: "messageAdded", threadId: "thread-a", message: row(1) });
    const arrived = reducer(live, kind === "room"
      ? { type: "groupPatched", group: group([], false), taskResponse: true }
      : { type: "taskSwitched", bot: bot([], false) });
    expect((arrived.groups[0] ?? arrived.bots[0]!).messages).toEqual([row(1)]);
  });

  it("keeps a synced insert and a later removal when the room's switch response follows its stream", () => {
    const old = group([row(1), { ...row(3), parentId: "m1" }], false);
    const reply: Action = { type: "groupPatched", group: old, taskResponse: true };
    const opened = reducer({ ...initialState, groups: [{ ...old, threadId: "other" }] }, { type: "groupPatched", group: old });
    const threadId = old.threadId;
    const added = reducer(opened, { type: "messageAdded", threadId, message: { ...row(2), parentId: "m1" }, imported: true });
    const moved = reducer(added, { type: "messagePatched", threadId, message: { ...row(3), parentId: "m2" }, moved: true });
    const live = reducer(moved, { type: "threadActive", threadId, activeLeafId: "m3" });
    expect(live.groups[0]!.messages.map(message => message.id)).toEqual(["m1", "m2", "m3"]);
    expect(reducer(live, reply)).toBe(live);
    const removed = reducer(live, { type: "groupPatched", group: group([row(3)], false) });
    expect(reducer(removed, reply).groups[0]!.messages).toEqual([row(3)]);
  });

  it("opens a task from the reply alone unless the task or group is gone", () => {
    const tasks = ["thread-a", "other"].map((threadId, createdAt) => ({ threadId, title: threadId, createdAt }));
    const old = { ...group([row(1)], false), tasks };
    const current = { ...old, threadId: "other", messages: [] };
    const reply: Action = { type: "groupPatched", group: old, taskResponse: true };
    const opened = reducer({ ...initialState, groups: [current] }, reply);
    expect(opened.groups[0]!.threadId).toBe(old.threadId);
    expect(opened.groups[0]!.messages).toEqual(old.messages);
    const removed = reducer(opened, { type: "groupPatched", group: { ...current, tasks: tasks.slice(1) } });
    expect(reducer(removed, reply)).toBe(removed);
    const gone = reducer(opened, { type: "groupDeleted", groupId: old.id });
    expect(reducer(gone, reply)).toBe(gone);
  });

  it.each(["bot", "room"] as const)("keeps an imported parent above the opening %s page", kind => {
    const threadId = "other";
    const start = bot([row(0)], false);
    const opened = kind === "room"
      ? reducer({ ...initialState, groups: [group(start.messages, false)] }, { type: "groupPatched", group: { id: "g", threadId } })
      : reducer({ ...initialState, bots: [start] }, { type: "botPatched", bot: { ...start, threadId, messages: undefined } });
    const page = rows(2, 202).map(message => ({ ...message, parentId: `m${message.at - 1}` }));
    for (const incoming of [[row(1)], [row(1), ...page]]) {
      let state = opened;
      for (const message of incoming) state = reducer(state, { type: "messageAdded", threadId, message, imported: true });
      const frame = { threadId, messages: page, hasMore: true };
      const next = reducer(state, kind === "room"
        ? { type: "groupPatched", group: { id: "g", ...frame } }
        : { type: "botPatched", bot: { ...start, ...frame } });
      const chat = next.groups[0] ?? next.bots[0]!;
      expect.soft(chat.messages.map(message => message.id)).toEqual(rows(1, 202).map(message => message.id));
      expect.soft(chat.hasMore).toBe(true);
    }
  });

  it.each([true, false])("keeps a room line between the switch and its two copies of the page (hasMore=%s)", hasMore => {
    const room = group(rows(50, 60), true);
    const threadId = "other";
    const slim = { id: room.id, threadId };
    const pending = reducer({ ...initialState, groups: [room] }, { type: "groupPatched", group: slim });
    const live = reducer(pending, { type: "messageAdded", threadId, message: row(13) });
    const frame: Action = { type: "groupPatched", group: { ...slim, messages: rows(10, 13), hasMore } };
    const arrived = reducer(reducer(live, { ...frame, taskResponse: true }), frame);
    expect(arrived.groups[0]!.messages.map(row => row.id)).toEqual(["m10", "m11", "m12", "m13"]);
    expect(reducer(arrived, frame).groups[0]!.messages).toEqual(rows(10, hasMore ? 14 : 13));
  });

  it("keeps older questions unpinned after a same-thread task response", () => {
    const opened = bot(rows(271, 301), true);
    const scrolled = scrollBack({ ...initialState, bots: [opened] });
    expect(pinnedQuestion(scrolled.bots[0]!)).toBeNull();

    const refreshed = reducer(scrolled, {
      type: "taskSwitched",
      bot: { ...opened, messages: scrolled.bots[0]!.messages, hasMore: false, pageHead: question.id },
    });
    expect.soft(refreshed.bots[0]!.pageHead).toBe("m271");
    expect(pinnedQuestion(refreshed.bots[0]!)).toBeNull();
  });

  it("keeps older group questions unpinned after deleting an inactive task", () => {
    const active = { threadId: "thread-a", title: "Active", createdAt: 1 };
    const inactive = { threadId: "thread-b", title: "Inactive", createdAt: 2 };
    const room = { ...group(rows(271, 301), true), tasks: [active, inactive] };
    const scrolled = scrollBack({ ...initialState, groups: [room] });
    const refreshed = reducer(scrolled, {
      type: "groupPatched",
      group: { id: room.id, threadId: room.threadId, tasks: [active], messages: scrolled.groups[0]!.messages },
    });
    expect.soft(refreshed.groups[0]!.pageHead).toBe("m271");
    expect(pinnedQuestion(refreshed.groups[0]!)).toBeNull();
  });

  it("keeps messages, hasMore and pageHead on metadata patches", () => {
    const page = rows(271, 301);
    const scrolled = scrollBack({ ...initialState, bots: [bot(page, true)], groups: [group(page, true)] });
    const botPatched = reducer(scrolled, {
      type: "botPatched", bot: { ...bot(page, false), messages: undefined, name: "Renamed bot", pageHead: question.id },
    });
    const patched = reducer(botPatched, {
      type: "groupPatched", group: { id: "g", name: "Renamed room", hasMore: false, pageHead: question.id },
    });
    expect(patched.bots[0]!.name).toBe("Renamed bot");
    expect(patched.groups[0]!.name).toBe("Renamed room");
    for (const list of ["bots", "groups"] as const) {
      expect(patched[list][0]!.messages).toBe(scrolled[list][0]!.messages);
      expect(patched[list][0]!.hasMore).toBe(true);
      expect(patched[list][0]!.pageHead).toBe("m271");
    }
  });

  it("clears supplied page heads on hydrate and botAdded", () => {
    const page = rows(271, 301);
    const incomingBot = { ...bot(page, true), pageHead: "m271" };
    const incomingGroup = { ...group(page, true), pageHead: "m271" };
    const hydrated = hydrate(initialState, [incomingBot], [incomingGroup]);
    const added = reducer(initialState, { type: "botAdded", bot: incomingBot });
    for (const chat of [hydrated.bots[0]!, hydrated.groups[0]!, added.bots[0]!]) {
      expect(chat.pageHead).toBeUndefined();
      expect(chat.messages).toEqual(page);
      expect(chat.hasMore).toBe(true);
    }
  });
});

describe("task switch snapshot", () => {
  const msg = (id: string, at: number, parentId?: string): Message =>
    ({ id, role: "bot", kind: "text", text: id, at, parentId }) as Message;
  const echo = (threadId: string, messages: Message[], activeLeafId?: string): Bot => ({
    id: "echo",
    threadId,
    name: "Echo",
    title: "",
    description: "",
    notifications: true,
    color: "green",
    unread: false,
    modelSelection: { instanceId: "x", model: "y" },
    messages,
    activeLeafId,
  });

  it("keeps newer live messages and leaf over an older snapshot", () => {
    const m1 = msg("m1", 1);
    const m2 = msg("m2", 2, "m1");
    const state = { ...initialState, bots: [echo("t1", [m1, m2], "m2")] };
    const next = reducer(state, { type: "taskSwitched", bot: echo("t1", [m1], "m1") });
    expect(next.bots[0]!.messages.map((m) => m.id)).toEqual(["m1", "m2"]);
    expect(next.bots[0]!.activeLeafId).toBe("m2");
  });

  it("drops a response for a task the user already switched away from", () => {
    let state = { ...initialState, bots: [echo("t0", [msg("a", 1)], "a")] };
    state = reducer(state, { type: "switchTask", botId: "echo", threadId: "t1", generation: 1 });
    state = reducer(state, { type: "switchTask", botId: "echo", threadId: "t2", generation: 2 });
    const next = reducer(state, { type: "taskSwitched", bot: echo("t1", [msg("b", 2)], "b"), generation: 1 });
    expect(next.bots[0]!.threadId).toBe("t0");
    expect(next.bots[0]!.messages.map((m) => m.id)).toEqual(["a"]);
  });

  it("does not reopen a wake after its task closed before the response landed", () => {
    const home = echo("t0", [msg("a", 1)], "a");
    const wake = echo("t1", [msg("b", 2)], "b");
    let state = reducer({ ...initialState, bots: [home] }, { type: "switchTask", botId: "echo", threadId: "t1", wakeRunId: "wake", generation: 1 });
    state = reducer(state, { type: "botPatched", bot: wake });
    state = reducer(state, { type: "botPatched", bot: home });
    expect(reducer(state, { type: "taskSwitched", bot: wake, generation: 1 })).toBe(state);
  });

  it("keeps the search hit in this task over a pending task switch", () => {
    const home = echo("t0", [msg("a", 1)], "a");
    let state = reducer({ ...initialState, bots: [home] }, { type: "switchTask", botId: "echo", threadId: "t1", generation: 1 });
    state = reducer(state, { type: "select", id: "echo", searchLanding: { threadId: "t0", request: new AbortController() } });
    expect(reducer(state, { type: "taskSwitched", bot: echo("t1", []), generation: 1 })).toBe(state);
  });

  const forked = () => [msg("r", 1), msg("a", 2, "r"), msg("b", 3, "r")];

  it.each(["edit", "unloaded", "earlier"])("keeps the live branch and its waits over a late wake response (%s)", (change) => {
    const wait: Message = { ...msg("wait", 0), kind: "note", workerPermission: "open", text: "[pane abc00001] PERMISSION: Review" };
    const frame = { ...echo("t1", forked(), "b"), hasMore: true, workerPermissions: [wait] };
    let state = { ...initialState, bots: [echo("t0", [], "old")] };
    state = reducer(state, { type: "switchTask", botId: "echo", threadId: "t1", generation: 1 });
    state = reducer(state, { type: "botPatched", bot: frame });
    expect(state.bots[0]!.workerPermissions).toEqual([wait]);
    const leaf = change === "earlier" ? "a" : change;
    state = reducer(state, change === "edit"
      ? { type: "messageAdded", threadId: "t1", message: { ...msg(leaf, 4), role: "user" }, workerPermissions: [] }
      : { type: "threadActive", threadId: "t1", activeLeafId: leaf, workerPermissions: [] });
    expect(state.bots[0]).toMatchObject({ activeLeafId: leaf, workerPermissions: [] });
    const next = reducer(state, { type: "taskSwitched", bot: frame, generation: 1 });
    expect(next.bots[0]).toMatchObject({ activeLeafId: leaf, workerPermissions: [] });
  });

  it("keeps a branch chosen after the switch request over its delayed snapshot", () => {
    let state = { ...initialState, bots: [echo("t1", forked(), "b")] };
    state = reducer(state, { type: "switchTask", botId: "echo", threadId: "t1", generation: 1 });
    state = reducer(state, { type: "switchBranch", botId: "echo", messageId: "a" });
    const next = reducer(state, { type: "taskSwitched", bot: echo("t1", forked(), "b"), generation: 1 });
    expect(next.bots[0]!.activeLeafId).toBe("a");
  });

  it("applies the leaf of a snapshot requested after the branch choice", () => {
    let state = { ...initialState, bots: [echo("t1", forked(), "b")] };
    state = reducer(state, { type: "switchTask", botId: "echo", threadId: "t1", generation: 1 });
    state = reducer(state, { type: "switchBranch", botId: "echo", messageId: "a" });
    state = reducer(state, { type: "switchTask", botId: "echo", threadId: "t1", generation: 2 });
    const next = reducer(state, { type: "taskSwitched", bot: echo("t1", forked(), "b"), generation: 2 });
    expect(next.bots[0]!.activeLeafId).toBe("b");
  });

  it("applies the leaf of a snapshot for another thread despite a branch choice", () => {
    let state = { ...initialState, bots: [echo("t1", forked(), "b")] };
    state = reducer(state, { type: "switchTask", botId: "echo", threadId: "t2", generation: 1 });
    state = reducer(state, { type: "switchBranch", botId: "echo", messageId: "a" });
    const next = reducer(state, { type: "taskSwitched", bot: echo("t2", [msg("x", 4)], "x"), generation: 1 });
    expect(next.bots[0]!.threadId).toBe("t2");
    expect(next.bots[0]!.activeLeafId).toBe("x");
  });
});
