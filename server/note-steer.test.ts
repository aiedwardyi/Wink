import { chmodSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ensureDirs } from "./config.ts";
import { paneNotesForTurn, paneNoteText } from "./context-compaction.ts";
import type { ProviderAdapter, ProviderInstance } from "./contracts.ts";
import { ClaudeDriver } from "./drivers/claude.ts";
import { CodexDriver } from "./drivers/codex.ts";
import { GrokAgentDriver } from "./drivers/acp/grok.ts";
import { PaneWakeScheduler, PANE_WAKE_DEBOUNCE_MS, paneNoteWaiting } from "./pane-wake.ts";
import { NoteSteerer, steerUntilTaken } from "./note-steer.ts";
import { composeUserTurnPrompt, userTurnReactionKeys } from "./replies.ts";
import { Store } from "./store.ts";
import { recordEvents, type EventRecorder } from "./testing/events.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "testing", "fake-claude-cli.ts");
const FAKE_CODEX = join(dirname(fileURLToPath(import.meta.url)), "testing", "fake-codex-app-server.ts");
const FAKE_ACP = join(dirname(fileURLToPath(import.meta.url)), "testing", "fake-acp-cli.ts");

interface HarnessState {
  live?: string;
  busy: boolean;
  canSteer: boolean;
  enabled: boolean;
  paused: boolean;
  holds?: boolean;
}

function harness(overrides: { live?: string; steer?: (text: string) => Promise<boolean>; wake?: () => void } = {}) {
  const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
  const bot = store.createBot();
  const state: HarnessState = { live: "turn-1", busy: true, canSteer: true, enabled: true, paused: false, ...overrides };
  const steer = vi.fn(overrides.steer ?? (async () => true));
  const wake = vi.fn(overrides.wake ?? (() => {}));
  const steerer = new NoteSteerer({
    enabled: () => state.enabled,
    paused: () => state.paused,
    holds: () => state.holds === true,
    liveTurn: () => state.live,
    busy: () => state.busy,
    steer: (_botId, _threadId, text) => (state.canSteer ? steer(text) : undefined),
    messages: (threadId) => store.activePath(threadId),
    deliveredId: (botId, threadId) => store.taskByThread(botId, threadId)?.paneNotesDeliveredId ?? undefined,
    markDelivered: (botId, threadId, noteId) => store.markPaneNotesDelivered(botId, threadId, noteId),
    wake,
  });
  const note = (text: string) => store.appendMessage(bot.threadId, { role: "bot", kind: "note", text });
  const delivered = () => store.taskByThread(bot.id, bot.threadId)?.paneNotesDeliveredId;
  const nextPrefix = () => paneNotesForTurn(store.activePath(bot.threadId), new Set(), delivered() ?? undefined, false).notes;
  const arrive = (pane?: string) => steerer.noteArrived(bot.id, bot.threadId, pane);
  return { store, bot, state, steer, wake, note, delivered, nextPrefix, arrive };
}

it("steers a report from an own PC into a running turn, never another one's", async () => {
  const h = harness();
  h.store.appendMessage(h.bot.threadId, { role: "bot", kind: "note", text: "Team report", quiet: true, reportIds: ["a"] });
  h.store.appendMessage(h.bot.threadId, { role: "bot", kind: "note", text: "Own report", quiet: true, reportIds: ["b"], knownReport: true });
  h.note("Helper finished");
  await h.arrive();
  expect(h.steer).toHaveBeenCalledOnce();
  expect(h.steer.mock.calls[0]![0]).toContain("Helper finished");
  expect(h.steer.mock.calls[0]![0]).toContain("Own report");
  expect(h.steer.mock.calls[0]![0]).not.toContain("Team report");
});

describe("steerUntilTaken", () => {
  it("calls onTaken at the read, and only when the model took the text in", async () => {
    const taken: string[] = [];
    const steerWith = (ok: boolean) => {
      let read: ((taken: boolean) => void) | undefined;
      const result = steerUntilTaken({
        capabilities: { queueing: true, steerConsumed: true } as ProviderAdapter["capabilities"],
        steer: async (_threadId, _text, consumed) => {
          read = consumed;
          return true;
        },
      }, "t-taken", "note", () => taken.push(String(ok)));
      read?.(ok);
      return result;
    };
    const yes = steerWith(true);
    expect(taken).toEqual(["true"]);
    await expect(yes).resolves.toBe(true);
    await expect(steerWith(false)).resolves.toBe(false);
    expect(taken).toEqual(["true"]);
  });
});

describe("NoteSteerer", () => {
  const EVENTS = [
    "DONE Review branch=local sha=abcd dirty=no", "FAIL Review branch=local sha=abcd dirty=no",
    "BLOCKED Review branch=local sha=abcd dirty=no", "FINISHED: command ended without a report.",
    "EXITED: pane shell ended with code 1", "WAITING: this worker is stuck on an on-screen prompt",
    "PERMISSION: Review the request in the worker.", "STALLED: no screen change for 2 min and no report.",
    "Turn ended",
  ];

  /** One worker event and one later update reach a busy bot, with the real wake behind them. */
  async function eventWhileBusy(event: string, canSteer: boolean) {
    const { bot, store, state, steer, arrive, nextPrefix, note } = harness({
      wake: () => scheduler.noteArrived(bot.id, bot.threadId),
    });
    state.canSteer = canSteer;
    const woken: string[][] = [];
    const scheduler = new PaneWakeScheduler({
      enabled: () => true, busy: () => state.busy,
      hasNotes: () => paneNoteWaiting(store, bot.id, bot.threadId),
      wake() {
        woken.push(nextPrefix());
        store.markPaneNotesDelivered(bot.id, bot.threadId, store.activePath(bot.threadId).at(-1)!.id);
      },
    });
    store.appendMessage(bot.threadId, { role: "bot", kind: "note", workerSessionId: "abc00001-pane",
      text: "[pane abc00001] " + event, workerPermission: event.startsWith("PERMISSION:") ? "open" : undefined,
      queuedReport: event === "Turn ended" ? { sentAt: Date.now(), turnEnded: true } : undefined });
    await arrive("abc00001-pane");
    const inTurn = steer.mock.calls.map(([text]) => text);
    note("[pane abc00002] Another update");
    await arrive("abc00002-pane");
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    expect(woken).toEqual([]);
    state.busy = false;
    state.live = undefined;
    for (let turn = 0; turn < 2; turn++) {
      scheduler.settled();
      await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    }
    return { inTurn, steered: steer.mock.calls.map(([text]) => text), woken, left: nextPrefix() };
  }

  it.each(EVENTS)("gives a busy bot the event in the turn it is running, and never again (%s)", async event => {
    vi.useFakeTimers();
    try {
      const { inTurn, steered, woken, left } = await eventWhileBusy(event, true);
      expect(inTurn).toHaveLength(1);
      expect(inTurn[0]).toContain(event);
      expect(steered.filter(text => text.includes(event))).toHaveLength(1);
      expect(steered.filter(text => text.includes("Another update"))).toHaveLength(1);
      expect(woken).toEqual([]);
      expect(left).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(EVENTS)("wakes a bot once after its turn when its AI cannot take the event in it (%s)", async event => {
    vi.useFakeTimers();
    try {
      const { steered, woken, left } = await eventWhileBusy(event, false);
      expect(steered).toEqual([]);
      expect(woken).toHaveLength(1);
      expect(woken.flat().filter(line => line.includes(event))).toHaveLength(1);
      expect(left).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("hands a note to the wake while a teammate's turn waits on the thread, leaving the watermark", async () => {
    const { store, bot, state, steer, wake, note, delivered, nextPrefix, arrive } = harness();
    const earlier = note("[pane worker01] DONE: earlier");
    store.markPaneNotesDelivered(bot.id, bot.threadId, earlier.id);
    state.holds = true;
    const stored = note("[pane worker01] DONE: ram gate fixed");
    await arrive("worker01");
    expect(steer).not.toHaveBeenCalled();
    expect(wake).toHaveBeenCalledExactlyOnceWith(bot.id, bot.threadId, "worker01");
    expect(delivered()).toBe(earlier.id);
    expect(nextPrefix()).toEqual([paneNoteText(stored.text!)]);
  });

  it("still steers into the user's live turn when nothing holds", async () => {
    const { state, steer, wake, note, delivered, arrive } = harness();
    state.holds = false;
    const stored = note("[pane worker01] DONE: verified");
    await arrive("worker01");
    expect(steer).toHaveBeenCalledExactlyOnceWith(paneNoteText(stored.text!));
    expect(wake).not.toHaveBeenCalled();
    expect(delivered()).toBe(stored.id);
  });

  it("steers a note into the busy teacher's live turn with the prefix text and skips the wake", async () => {
    const { steer, wake, note, delivered, nextPrefix, arrive } = harness();
    const stored = note("[pane worker01] DONE: verified");
    await arrive("worker01");
    expect(steer).toHaveBeenCalledExactlyOnceWith(paneNoteText(stored.text!));
    expect(delivered()).toBe(stored.id);
    expect(wake).not.toHaveBeenCalled();
    expect(nextPrefix()).toEqual([]);
  });

  it("delivers two notes from the same tick once each, in storage order", async () => {
    const { steer, wake, note, delivered, arrive } = harness();
    const first = note("[pane a] first");
    const second = note("[pane b] second");
    await Promise.all([arrive("a"), arrive("b")]);
    expect(steer).toHaveBeenCalledExactlyOnceWith([paneNoteText(first.text!), paneNoteText(second.text!)].join("\n\n"));
    expect(delivered()).toBe(second.id);
    expect(wake).not.toHaveBeenCalled();
  });

  it("waits for an in-flight steer before steering the next note", async () => {
    let release: (ok: boolean) => void = () => {};
    const { steer, note, delivered, arrive } = harness({
      steer: () => new Promise<boolean>((resolve) => (release = resolve)),
    });
    const first = note("[pane a] first");
    const pending = arrive("a");
    await vi.waitFor(() => expect(steer).toHaveBeenCalledTimes(1));
    const second = note("[pane b] second");
    const next = arrive("b");
    await Promise.resolve();
    expect(steer).toHaveBeenCalledTimes(1);
    release(true);
    await pending;
    await vi.waitFor(() => expect(steer).toHaveBeenCalledTimes(2));
    release(true);
    await next;
    expect(steer.mock.calls.map(([text]) => text)).toEqual([paneNoteText(first.text!), paneNoteText(second.text!)]);
    expect(delivered()).toBe(second.id);
  });

  it("falls back to one wake when the steer is rejected", async () => {
    const { wake, note, delivered, nextPrefix, arrive } = harness({ steer: async () => false });
    const stored = note("[pane worker01] DONE");
    await arrive("worker01");
    expect(wake).toHaveBeenCalledOnce();
    expect(delivered()).toBeUndefined();
    expect(nextPrefix()).toEqual([paneNoteText(stored.text!)]);
  });

  it("falls back to one wake when the steer throws", async () => {
    const { wake, note, delivered, arrive } = harness({ steer: async () => Promise.reject(new Error("stdin closed")) });
    note("[pane worker01] DONE");
    await arrive("worker01");
    expect(wake).toHaveBeenCalledOnce();
    expect(delivered()).toBeUndefined();
  });

  it("steers a note held earlier together with a new one, oldest first", async () => {
    const { store, bot, steer, wake, note, delivered, arrive } = harness();
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Run the workers" });
    const held = note("[pane a] held while the pane was closed");
    store.markPaneNotesSkipped(bot.id, bot.threadId, held.id);
    const fresh = note("[pane b] new");
    await arrive("b");
    expect(steer).toHaveBeenCalledExactlyOnceWith([paneNoteText(held.text!), paneNoteText(fresh.text!)].join("\n\n"));
    expect(delivered()).toBe(fresh.id);
    expect(wake).not.toHaveBeenCalled();
  });

  it("leaves an idle bot, a turn still claiming or dispatching, a turn on another thread and an engine without steer to the wake", async () => {
    for (const setup of [
      (state: HarnessState) => (state.live = undefined),
      (state: HarnessState) => (state.canSteer = false),
    ]) {
      const { state, steer, wake, note, delivered, arrive } = harness();
      setup(state);
      note("[pane a] DONE");
      await arrive("a");
      expect(steer).not.toHaveBeenCalled();
      expect(wake).toHaveBeenCalledExactlyOnceWith(expect.any(String), expect.any(String), "a");
      expect(delivered()).toBeUndefined();
    }
  });

  it("marks a steer the turn took as it ended, while no new turn has started", async () => {
    const { state, wake, note, delivered, arrive } = harness({
      steer: async () => {
        state.live = undefined;
        state.busy = false;
        return true;
      },
    });
    const stored = note("[pane a] DONE");
    await arrive("a");
    expect(delivered()).toBe(stored.id);
    expect(wake).not.toHaveBeenCalled();
  });

  it("leaves the watermark to a turn that started mid-steer", async () => {
    const { store, bot, state, wake, note, delivered, arrive } = harness({
      steer: async () => {
        state.live = undefined;
        return true;
      },
    });
    const earlier = note("[pane a] earlier");
    store.markPaneNotesDelivered(bot.id, bot.threadId, earlier.id);
    note("[pane b] DONE");
    await arrive("b");
    expect(delivered()).toBe(earlier.id);
    expect(wake).toHaveBeenCalledOnce();
  });

  it("leaves a note to the wake when sharing is off or wakes are paused", async () => {
    for (const setup of [
      (state: HarnessState) => (state.enabled = false),
      (state: HarnessState) => (state.paused = true),
    ]) {
      const { state, steer, wake, note, delivered, arrive } = harness();
      setup(state);
      note("[pane a] DONE");
      await arrive("a");
      expect(steer).not.toHaveBeenCalled();
      expect(wake).toHaveBeenCalledExactlyOnceWith(expect.any(String), expect.any(String), "a");
      expect(delivered()).toBeUndefined();
    }
  });

  it("marks a note the CLI ran itself as a new turn after the failed one", async () => {
    const { state, wake, note, delivered, arrive } = harness({
      steer: async () => {
        state.live = "turn-2";
        return true;
      },
    });
    const stored = note("[pane a] DONE");
    await arrive("a");
    expect(delivered()).toBe(stored.id);
    expect(wake).not.toHaveBeenCalled();
  });

  it("keeps a newer watermark a turn set while the steer was in flight", async () => {
    let newer = "";
    const { store, bot, state, wake, note, delivered, arrive } = harness({
      steer: async () => {
        newer = note("[pane b] later").id;
        store.markPaneNotesDelivered(bot.id, bot.threadId, newer);
        state.live = undefined;
        state.busy = false;
        return true;
      },
    });
    note("[pane a] DONE");
    await arrive("a");
    expect(delivered()).toBe(newer);
    expect(wake).not.toHaveBeenCalled();
  });

  it("still steers the next note after a run whose wake threw", async () => {
    const results = [false, true];
    const { steer, note, delivered, arrive } = harness({
      steer: async () => results.shift()!,
      wake: () => {
        throw new Error("wake failed");
      },
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    note("[pane a] first");
    await arrive("a").catch(() => {});
    const second = note("[pane b] second");
    await arrive("b").catch(() => {});
    expect(steer).toHaveBeenCalledTimes(2);
    expect(delivered()).toBe(second.id);
    warn.mockRestore();
  });

  it("wakes once when the wake itself throws", async () => {
    const { wake, note, arrive } = harness({
      steer: async () => false,
      wake: () => {
        throw new Error("wake failed");
      },
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    note("[pane a] DONE");
    await arrive("a").catch(() => {});
    expect(wake).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it("replays a steered note as history in a fresh provider session, not as new", async () => {
    const { store, bot, note, delivered, arrive } = harness();
    note("[pane a] DONE");
    await arrive("a");
    const path = store.activePath(bot.threadId);
    const inline = paneNotesForTurn(path, new Set(), delivered() ?? undefined, true, true, 200_000);
    expect(inline.notes).toEqual([]);
    expect(inline.ids).toEqual([]);
    expect(paneNotesForTurn(path, new Set(), delivered() ?? undefined, true, false).notes).toEqual([]);
  });
});

describe("steering into the Claude driver (fake CLI)", () => {
  let instance: ProviderInstance | undefined;
  let recorder: EventRecorder | undefined;

  const dispose = async () => {
    recorder?.stop();
    await instance?.dispose();
    instance = undefined;
  };
  afterEach(dispose);

  // fail-steer waits for the steer after its first request; hang never requests
  async function liveTurn(mode: "hang" | "fail-steer", failSteer = "") {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    const claude = await ClaudeDriver.create({
      instanceId: "claude-steer",
      displayName: "Claude",
      enabled: true,
      environment: { FAKE_CLAUDE_MODE: mode, FAKE_CLAUDE_FAIL_STEER: failSteer },
      config: { cli: FAKE_CLI, permissionMode: "bypassPermissions" },
    });
    instance = claude;
    const adapter = claude.adapter;
    const events = recordEvents(adapter);
    recorder = events;
    const store = new Store(() => ({ instanceId: "claude-steer", model: "claude-fake" }));
    const bot = store.createBot();
    let live: string | undefined;
    adapter.onEvent((event) => {
      if (event.type === "turn.started") live = event.turnId;
      if (event.type === "turn.completed" && event.turnId === live) live = undefined;
    });
    await adapter.sendTurn({ threadId: bot.threadId, text: "work", model: "claude-fake" });
    await events.until((event) => mode === "hang" ? event.type === "session.started" : event.type === "content.delta" && event.delta === "working");
    let written: Promise<boolean> | undefined;
    const wake = vi.fn();
    const steerer = new NoteSteerer({
      enabled: () => true,
      paused: () => false,
      liveTurn: () => live,
      busy: (_botId, threadId) => adapter.hasSession(threadId),
      steer: (_botId, threadId, text) => steerUntilTaken({
        capabilities: adapter.capabilities,
        steer: (id, body, consumed) => (written = adapter.steer!(id, body, consumed)),
      }, threadId, text),
      messages: (threadId) => store.activePath(threadId),
      deliveredId: (botId, threadId) => store.taskByThread(botId, threadId)?.paneNotesDeliveredId ?? undefined,
      markDelivered: (botId, threadId, noteId) => store.markPaneNotesDelivered(botId, threadId, noteId),
      wake,
    });
    const delivered = () => store.taskByThread(bot.id, bot.threadId)?.paneNotesDeliveredId;
    const nextPrefix = () => paneNotesForTurn(store.activePath(bot.threadId), new Set(), delivered() ?? undefined, false).notes;
    const arrive = () => {
      const stored = store.appendMessage(bot.threadId, { role: "bot", kind: "note", text: "[pane abcdef01] DONE: worker finished" });
      return { stored, arrived: steerer.noteArrived(bot.id, bot.threadId, "abcdef01") };
    };
    const steered = async () => {
      await vi.waitFor(() => expect(written).toBeDefined());
      return written;
    };
    return { adapter, events, store, bot, wake, delivered, nextPrefix, arrive, steered };
  }

  it("keeps a note Stop cut off before the model's next request for the next turn", async () => {
    const { adapter, bot, wake, delivered, nextPrefix, arrive, steered } = await liveTurn("hang");
    const { stored, arrived } = arrive();
    await expect(steered()).resolves.toBe(true);
    await adapter.interruptTurn(bot.threadId);
    await arrived;
    expect(delivered()).toBeUndefined();
    expect(wake).toHaveBeenCalledOnce();
    expect(nextPrefix()).toEqual([paneNoteText(stored.text!)]);
  });

  it("leaves a note to the wake when the CLI dies after a failed turn, before its next request", async () => {
    const { wake, delivered, nextPrefix, arrive } = await liveTurn("fail-steer", "exit");
    const { stored, arrived } = arrive();
    await arrived;
    expect(delivered()).toBeUndefined();
    expect(wake).toHaveBeenCalledOnce();
    expect(nextPrefix()).toEqual([paneNoteText(stored.text!)]);
  });

  it("spends a note the CLI answers itself after a failed turn", async () => {
    const { events, wake, delivered, nextPrefix, arrive } = await liveTurn("fail-steer");
    const { stored, arrived } = arrive();
    await arrived;
    await vi.waitFor(() => expect(events.events.filter((event) => event.type === "turn.completed")).toHaveLength(2));
    expect(events.events.filter((event) => event.type === "turn.completed").map((event) => event.type === "turn.completed" && event.ok)).toEqual([false, true]);
    expect(delivered()).toBe(stored.id);
    expect(wake).not.toHaveBeenCalled();
    expect(nextPrefix()).toEqual([]);
  });

  it("never replays a note the model took in before its turn failed", async () => {
    const { events, wake, delivered, nextPrefix, arrive } = await liveTurn("fail-steer", "carried");
    const { stored, arrived } = arrive();
    await arrived;
    await expect(events.until((event) => event.type === "turn.completed")).resolves.toMatchObject({ ok: false });
    expect(delivered()).toBe(stored.id);
    expect(wake).not.toHaveBeenCalled();
    expect(nextPrefix()).toEqual([]);
  });

  it("keeps a steered reaction pending until the model takes it in", async () => {
    for (const [mode, failSteer, pending] of [["hang", "", true], ["fail-steer", "carried", false]] as const) {
      const { adapter, events, store, bot } = await liveTurn(mode, failSteer);
      const answer = store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "An earlier answer" });
      store.toggleReaction(bot.threadId, answer.id, "👍", "user");
      const opts = () => ({ messages: store.activePath(bot.threadId), delivered: store.taskByThread(bot.id, bot.threadId)?.reactionsDelivered });
      const steeredOpts = opts();
      const prompt = composeUserTurnPrompt("user correction", steeredOpts);
      const reactions = userTurnReactionKeys(steeredOpts);
      expect(prompt).toContain("👍");
      await expect(adapter.steer!(bot.threadId, prompt, (taken) => {
        if (taken) store.addReactionsDelivered(bot.id, bot.threadId, reactions);
      })).resolves.toBe(true);
      if (mode === "hang") await adapter.interruptTurn(bot.threadId);
      await events.until((event) => event.type === "turn.completed");
      expect(composeUserTurnPrompt("next", opts()).includes("👍")).toBe(pending);
      await dispose();
    }
  });
});

describe("steering into the Codex driver (fake app-server)", () => {
  let instance: ProviderInstance | undefined;
  let recorder: EventRecorder | undefined;

  afterEach(async () => {
    vi.useRealTimers();
    recorder?.stop();
    await instance?.dispose();
    instance = undefined;
  });

  async function liveTurn(steers: string[][], environment: Record<string, string> = {}) {
    ensureDirs();
    chmodSync(FAKE_CODEX, 0o755);
    const codex = await CodexDriver.create({
      instanceId: "codex-steer",
      displayName: "Codex",
      enabled: true,
      environment: { FAKE_CODEX_MODE: "steer", FAKE_CODEX_STEERS: JSON.stringify(steers), ...environment },
      config: { cli: FAKE_CODEX, fullAuto: false },
    });
    instance = codex;
    const adapter = codex.adapter;
    const events = recordEvents(adapter);
    recorder = events;
    const store = new Store(() => ({ instanceId: "codex-steer", model: "fake-codex-model" }));
    const bot = store.createBot();
    let live: string | undefined;
    adapter.onEvent((event) => {
      if (event.type === "turn.started") live = event.turnId;
      if (event.type === "turn.completed") live = undefined;
    });
    const delivered = () => store.taskByThread(bot.id, bot.threadId)?.paneNotesDeliveredId ?? undefined;
    const nextPrefix = () => paneNotesForTurn(store.activePath(bot.threadId), new Set(), delivered(), false).notes;
    const woken: string[][] = [];
    const scheduler = new PaneWakeScheduler({
      enabled: () => true,
      busy: (_botId, threadId) => adapter.hasSession(threadId),
      hasNotes: () => paneNoteWaiting(store, bot.id, bot.threadId),
      wake() {
        woken.push(nextPrefix());
        store.markPaneNotesDelivered(bot.id, bot.threadId, store.activePath(bot.threadId).at(-1)!.id);
      },
    });
    const asked: Array<Parameters<PaneWakeScheduler["noteArrived"]>> = [];
    const accepted: boolean[] = [];
    const reads: boolean[] = [];
    const steerer = new NoteSteerer({
      enabled: () => true,
      paused: () => false,
      liveTurn: () => live,
      busy: (_botId, threadId) => adapter.hasSession(threadId),
      steer: (_botId, threadId, text) => steerUntilTaken({
        capabilities: adapter.capabilities,
        steer: async (id, body, consumed) => {
          const written = await adapter.steer!(id, body, (taken) => { reads.push(taken); consumed!(taken); });
          accepted.push(written);
          return written;
        },
      }, threadId, text),
      messages: (threadId) => store.activePath(threadId),
      deliveredId: delivered,
      markDelivered: (botId, threadId, noteId) => store.markPaneNotesDelivered(botId, threadId, noteId),
      wake: (...wake) => asked.push(wake),
    });
    await adapter.sendTurn({ threadId: bot.threadId, text: "work" });
    const report = (name: string) => {
      const stored = store.appendMessage(bot.threadId, { role: "bot", kind: "note", text: `[pane abcdef01] DONE: ${name}` });
      return { line: paneNoteText(stored.text!), id: stored.id, arrived: steerer.noteArrived(bot.id, bot.threadId, "abcdef01") };
    };
    /** The wakes that follow once the turn is over, through the real debounce. */
    const wakes = async () => {
      await events.until((event) => event.type === "turn.completed");
      vi.useFakeTimers();
      for (const wake of asked) scheduler.noteArrived(...wake);
      for (let turn = 0; turn < 2; turn++) {
        scheduler.settled();
        await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
      }
      return woken;
    };
    const working = () => events.until((event) => event.type === "content.delta" && event.delta === "working");
    return { adapter, events, bot, accepted, reads, delivered, nextPrefix, report, wakes, working };
  }

  it("counts a report as given at the read, not when the server accepts it, and never wakes for it", async () => {
    const { adapter, bot, accepted, reads, delivered, nextPrefix, report, wakes, working } = await liveTurn([["accept"], ["accept", "read:0", "read:1", "work", "done"]]);
    await working();
    const { id, arrived } = report("tests pass");
    await vi.waitFor(() => expect(accepted).toEqual([true]));
    expect(reads).toEqual([]);
    expect(delivered()).toBeUndefined();
    await expect(adapter.steer!(bot.threadId, "and the docs")).resolves.toBe(true);
    await arrived;
    expect(reads).toEqual([true]);
    expect(delivered()).toBe(id);
    expect(await wakes()).toEqual([]);
    expect(nextPrefix()).toEqual([]);
  });

  it.each(["done", "fail", "exit", "stop"])("wakes once after a turn that ended before the read (%s)", async (how) => {
    const { adapter, bot, accepted, reads, report, wakes, working } = await liveTurn([how === "stop" ? ["accept"] : ["accept", how]]);
    await working();
    const { line, arrived } = report("tests pass");
    await vi.waitFor(() => expect(accepted).toEqual([true]));
    if (how === "stop") await adapter.interruptTurn(bot.threadId);
    await arrived;
    expect(reads).toEqual([false]);
    expect(await wakes()).toEqual([[line]]);
  });

  it("never wakes for a report the AI read before its turn failed", async () => {
    const { reads, report, wakes, working } = await liveTurn([["accept", "read:0", "fail"]]);
    await working();
    await report("tests pass").arrived;
    expect(reads).toEqual([true]);
    expect(await wakes()).toEqual([]);
  });

  it("gives two reports in flight once each, in one wake when neither was read", async () => {
    const read = await liveTurn([["accept", "read:0"], ["accept", "read:1", "done"]]);
    await read.working();
    await Promise.all([read.report("first").arrived, read.report("second").arrived]);
    expect(read.reads.every(Boolean)).toBe(true);
    expect(read.reads.length).toBeGreaterThan(0);
    expect(read.nextPrefix()).toEqual([]);
    await read.adapter.interruptTurn(read.bot.threadId);
    expect(await read.wakes()).toEqual([]);
    vi.useRealTimers();
    recorder?.stop();
    await instance?.dispose();

    const dropped = await liveTurn([["accept", "done"]]);
    await dropped.working();
    const first = dropped.report("first");
    await vi.waitFor(() => expect(dropped.accepted).toEqual([true]));
    const second = dropped.report("second");
    await Promise.all([first.arrived, second.arrived]);
    expect(dropped.reads).toEqual([false]);
    expect(await dropped.wakes()).toEqual([[first.line, second.line]]);
  });

  it("leaves a report to one wake while the turn waits on an approval", async () => {
    const { adapter, events, bot, accepted, reads, report, wakes } = await liveTurn([], { FAKE_CODEX_MODE: "approval" });
    const request = await events.until((event) => event.type === "request.opened");
    const { line, arrived } = report("tests pass");
    await arrived;
    expect(accepted).toEqual([false]);
    expect(reads).toEqual([]);
    await adapter.respondToRequest(bot.threadId, request.type === "request.opened" ? request.requestId! : "", { behavior: "allow" });
    expect(await wakes()).toEqual([[line]]);
  });

  it.each([["read:0", "id"], ["read:0", "text"], ["unread", "id"]])("settles a report sent after the final answer once (%s, matched by %s)", async (how, match) => {
    const { events, reads, delivered, report, wakes } = await liveTurn([["accept", ...(how === "unread" ? [] : [how, "work"]), "done"]], {
      FAKE_CODEX_READS: match,
      FAKE_CODEX_COMMENTARY: JSON.stringify([{ text: "All set.", phase: "final_answer" }]),
    });
    await events.until((event) => event.type === "item.completed" && event.itemType === "assistant_text" && event.phase === "final_answer");
    const { id, line, arrived } = report("tests pass");
    await arrived;
    expect(reads).toEqual([how !== "unread"]);
    if (how !== "unread") expect(delivered()).toBe(id);
    expect(await wakes()).toEqual(how === "unread" ? [[line]] : []);
  });

  it.each([[], ["other-work"], ["work"]])("wakes once after a failed turn without a read on an older server (%#)", async (...output) => {
    const { reads, report, wakes, working } = await liveTurn([["accept", ...output, "fail"]], { FAKE_CODEX_READS: "none" });
    await working();
    const { line, arrived } = report("tests pass");
    await arrived;
    expect(reads).toEqual([false]);
    expect(await wakes()).toEqual([[line]]);
  });

  it("keeps a helper note pending when an older server only accepts the write", async () => {
    const { adapter, bot, accepted, reads, delivered, report, working } = await liveTurn([["accept"], ["accept", "work", "done"]], { FAKE_CODEX_READS: "none" });
    await working();
    const { arrived } = report("tests pass");
    await vi.waitFor(() => expect(accepted).toEqual([true]));
    expect(reads).toEqual([]);
    expect(delivered()).toBeUndefined();
    await adapter.steer!(bot.threadId, "and the docs");
    await arrived;
  });

  it.each(["steer", "steer-quiet"])("settles a report once when an older server finishes the turn (%s)", async mode => {
    const { events, reads, report, wakes, working } = await liveTurn([["accept", "work", "done"]], { FAKE_CODEX_READS: "none", FAKE_CODEX_MODE: mode });
    if (mode === "steer") await working();
    else await events.until((event) => event.type === "thread.token-usage.updated");
    await report("tests pass").arrived;
    expect(reads).toEqual([true]);
    expect(await wakes()).toEqual([]);
  });
});

describe("steering into the Grok driver (fake ACP CLI)", () => {
  let instance: ProviderInstance | undefined;
  let recorder: EventRecorder | undefined;

  afterEach(async () => {
    vi.useRealTimers();
    recorder?.stop();
    await instance?.dispose();
    instance = undefined;
  });

  async function liveTurn(mode: "steer" | "steer-env-gate" | "steer-original-first" | "steer-removed") {
    ensureDirs();
    chmodSync(FAKE_ACP, 0o755);
    const grok = await GrokAgentDriver.create({
      instanceId: "grok-steer",
      displayName: "Grok",
      enabled: true,
      environment: { FAKE_ACP_MODE: mode, GROK_FOLLOW_UP_BEHAVIOR: "queue" },
      config: { cli: FAKE_ACP, fullAuto: true },
    });
    instance = grok;
    const adapter = grok.adapter;
    const events = recordEvents(adapter);
    recorder = events;
    const store = new Store(() => ({ instanceId: "grok-steer", model: "grok-4.7" }));
    const bot = store.createBot();
    let live: string | undefined;
    adapter.onEvent((event) => {
      if (event.type === "turn.started") live = event.turnId;
      if (event.type === "turn.completed") live = undefined;
    });
    const delivered = () => store.taskByThread(bot.id, bot.threadId)?.paneNotesDeliveredId ?? undefined;
    const nextPrefix = () => paneNotesForTurn(store.activePath(bot.threadId), new Set(), delivered(), false).notes;
    const woken: string[][] = [];
    const scheduler = new PaneWakeScheduler({
      enabled: () => true,
      busy: (_botId, threadId) => adapter.hasSession(threadId),
      hasNotes: () => paneNoteWaiting(store, bot.id, bot.threadId),
      wake() {
        woken.push(nextPrefix());
        store.markPaneNotesDelivered(bot.id, bot.threadId, store.activePath(bot.threadId).at(-1)!.id);
      },
    });
    const asked: Array<Parameters<PaneWakeScheduler["noteArrived"]>> = [];
    const steerer = new NoteSteerer({
      enabled: () => true,
      paused: () => false,
      liveTurn: () => live,
      busy: (_botId, threadId) => adapter.hasSession(threadId),
      steer: (_botId, threadId, text) => steerUntilTaken(adapter, threadId, text),
      messages: (threadId) => store.activePath(threadId),
      deliveredId: delivered,
      markDelivered: (botId, threadId, noteId) => store.markPaneNotesDelivered(botId, threadId, noteId),
      wake: (...wake) => asked.push(wake),
    });
    await adapter.sendTurn({ threadId: bot.threadId, text: "work" });
    await events.until((event) => event.type === "content.delta" && event.delta === "working");
    const report = (name: string) => {
      const stored = store.appendMessage(bot.threadId, { role: "bot", kind: "note", text: `[pane abcdef01] DONE: ${name}` });
      return { line: paneNoteText(stored.text!), id: stored.id, arrived: steerer.noteArrived(bot.id, bot.threadId, "abcdef01") };
    };
    const wakes = async () => {
      await events.until((event) => event.type === "turn.completed");
      vi.useFakeTimers();
      for (const wake of asked) scheduler.noteArrived(...wake);
      for (let turn = 0; turn < 2; turn++) {
        scheduler.settled();
        await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
      }
      return woken;
    };
    return { adapter, events, bot, delivered, nextPrefix, report, wakes };
  }

  it("interjects a helper report mid-turn once GROK_FOLLOW_UP_BEHAVIOR=steer is enabled and never wakes after", async () => {
    const { events, delivered, nextPrefix, report, wakes } = await liveTurn("steer-env-gate");
    const { id, line, arrived } = report("42");
    await arrived;
    // delivered during the running prompt, before the follow-up ran after end_turn
    expect(events.events.some((event) => event.type === "turn.completed")).toBe(false);
    expect(events.events).toContainEqual(expect.objectContaining({ type: "content.delta", delta: line }));
    expect(delivered()).toBe(id);
    expect(await wakes()).toEqual([]);
    expect(nextPrefix()).toEqual([]);
  });

  it("marks a queued Grok report delivered without a duplicate post-turn wake when it runs after end_turn", async () => {
    const { delivered, nextPrefix, report, wakes } = await liveTurn("steer-original-first");
    const { id, arrived } = report("42");
    await arrived;
    expect(delivered()).toBe(id);
    expect(await wakes()).toEqual([]);
    expect(nextPrefix()).toEqual([]);
  });

  it("wakes once when a mid-turn Grok report is removed without interjection", async () => {
    const { adapter, bot, delivered, report, wakes } = await liveTurn("steer-removed");
    const { line, arrived } = report("42");
    await arrived;
    expect(delivered()).toBeUndefined();
    await adapter.interruptTurn(bot.threadId);
    expect(await wakes()).toEqual([[line]]);
  });
});
